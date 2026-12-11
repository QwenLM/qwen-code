/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { DaemonStatusReportLevel } from '@qwen-code/web-shell/daemon-react-sdk';
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover';
import styles from './DaemonStatusDialog.module.css';

const INFO_HINT_CLOSE_DELAY_MS = 120;

// One level→badge map for the whole dialog: the Overview rollup and the
// Diagnostics section/cell badges must never drift into two colours for the
// same report level.
export function levelClass(
  level: DaemonStatusReportLevel | 'unavailable',
): string | undefined {
  switch (level) {
    case 'ok':
      return styles.levelOk;
    case 'warning':
      return styles.levelWarning;
    case 'error':
      return styles.levelError;
    default:
      return styles.levelUnavailable;
  }
}

// Self-documenting metric: an ⓘ affordance next to a chart title whose click /
// tap toggles a portaled explanation bubble (and desktop mouse hover previews
// it). Portal positioning via `PopoverContent` (`useWebShellPortalRoot()` +
// Floating UI collision shift) prevents right-edge clipping on narrow mobile
// viewports, while keeping the trigger button a sibling of `<h3>` so the
// heading's accessible name stays clean.
function InfoHint({ text }: { text: string }) {
  const [clickOpen, setClickOpen] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const open = clickOpen || hoverOpen;
  const contentId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  const cancelHoverClose = useCallback(() => {
    if (closeTimerRef.current !== undefined) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
  }, []);

  const scheduleHoverClose = useCallback(() => {
    cancelHoverClose();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = undefined;
      setHoverOpen(false);
    }, INFO_HINT_CLOSE_DELAY_MS);
  }, [cancelHoverClose]);

  useEffect(() => cancelHoverClose, [cancelHoverClose]);

  const closeAll = useCallback(() => {
    cancelHoverClose();
    setClickOpen(false);
    setHoverOpen(false);
  }, [cancelHoverClose]);

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeAll();
      }}
    >
      <span
        className={styles.infoHint}
        onPointerEnter={(e) => {
          if (e.pointerType === 'touch') return;
          cancelHoverClose();
          setHoverOpen(true);
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === 'touch') return;
          scheduleHoverClose();
        }}
      >
        <PopoverAnchor asChild>
          <button
            ref={triggerRef}
            type="button"
            className={styles.infoHintButton}
            aria-label={text}
            aria-expanded={open}
            aria-controls={open ? contentId : undefined}
            data-info-hint-trigger=""
            onClick={() => {
              cancelHoverClose();
              setClickOpen((prev) => !prev);
              setHoverOpen(false);
            }}
          >
            <span aria-hidden="true">ⓘ</span>
          </button>
        </PopoverAnchor>
      </span>
      <PopoverContent
        id={contentId}
        side="bottom"
        align="start"
        sideOffset={6}
        collisionPadding={8}
        className={styles.infoHintPopover}
        data-info-hint-popover=""
        data-info-hint-hover-only={open && !clickOpen ? '' : undefined}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onPointerDownOutside={(e) => {
          // Let the trigger button's own onClick handle toggling closed.
          if (
            e.target instanceof Node &&
            triggerRef.current?.contains(e.target)
          ) {
            e.preventDefault();
          }
        }}
        onFocusOutside={(e) => {
          if (
            e.target instanceof Node &&
            triggerRef.current?.contains(e.target)
          ) {
            e.preventDefault();
          }
        }}
        onPointerEnter={(e) => {
          if (e.pointerType === 'touch') return;
          cancelHoverClose();
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === 'touch') return;
          scheduleHoverClose();
        }}
      >
        {text}
      </PopoverContent>
    </Popover>
  );
}

export function Card({
  title,
  help,
  className,
  children,
}: {
  title: string;
  help?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      className={className ? `${styles.card} ${className}` : styles.card}
    >
      {/* Keep the ⓘ a SIBLING of the heading, not a child: the accessible-name
          algorithm folds a descendant button's `aria-label` (the whole help
          sentence) into the heading name, so a nested hint would make screen
          readers announce "Model API health Each failed attempt = 1 error…"
          in the heading rotor. The flex header preserves the visual inline
          layout. Cards without help keep the bare heading. */}
      {help ? (
        <div className={styles.cardHeader}>
          <h3 className={styles.cardTitle}>{title}</h3>
          <InfoHint text={help} />
        </div>
      ) : (
        <h3 className={styles.cardTitle}>{title}</h3>
      )}
      {children}
    </section>
  );
}

export function Row({
  label,
  value,
  valueClassName,
}: {
  label: string;
  value: ReactNode;
  valueClassName?: string;
}) {
  return (
    <div className={styles.row}>
      <span className={styles.rowLabel}>{label}</span>
      <span className={valueClassName ?? styles.rowValue}>{value}</span>
    </div>
  );
}

/**
 * Translate a backend enum token, falling back to the raw token when the
 * catalog has no entry — a daemon newer than this build must still show its
 * value rather than an untranslated message key.
 */
export function enumLabel(
  t: (key: string) => string,
  prefix: string,
  raw: string,
): string {
  const key = `${prefix}.${raw}`;
  const label = t(key);
  return label === key ? raw : label;
}
