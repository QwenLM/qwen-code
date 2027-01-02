/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ArchiveIcon,
  Columns2Icon,
  ExternalLinkIcon,
  FolderSymlinkIcon,
  MoreHorizontalIcon,
  PowerOffIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { useWebShellPortalRoot } from '../../portalRoot';
import { hasOpenModalSurface } from '../../utils/dom';
import { MAX_SPLIT_PANES } from '../../utils/splitUrl';
import { Button } from '../ui/button';
import { Drawer, DrawerContent, DrawerTitle } from '../ui/drawer';
import styles from './OverviewMobileSelectionBar.module.css';

// Keep the batch sheet above dialogs while open, then drop it behind modal
// dialogs and release pointer events as soon as the closing transition begins
// so the handed-off AlertDialog is clickable and focusable immediately.
const SHEET_Z_CLASS =
  'z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+2)] data-[state=closed]:z-[calc(var(--web-shell-dialog-backdrop-z-index,50)-1)] data-[state=closed]:pointer-events-none';

function cx(...classes: Array<string | false | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

export interface OverviewMobileBatchBarProps {
  readonly selectedCount: number;
  readonly batchBusy: boolean;
  readonly cancellableCount: number;
  readonly releasableCount: number;
  readonly movableCount?: number;
  readonly canArchive: boolean;
  readonly canDelete: boolean;
  readonly canOpen: boolean;
  readonly modelControls?: ReactNode;
  readonly onStop: () => void;
  readonly onRelease: () => void;
  readonly onMove?: () => void;
  readonly onArchive: () => void;
  readonly onDelete: () => void;
  readonly onOpenTab: () => void;
  readonly onOpenSplit?: () => void;
}

export function OverviewMobileBatchBar({
  selectedCount,
  batchBusy,
  cancellableCount,
  releasableCount,
  movableCount = 0,
  canArchive,
  canDelete,
  canOpen,
  modelControls,
  onStop,
  onRelease,
  onMove,
  onArchive,
  onDelete,
  onOpenTab,
  onOpenSplit,
}: OverviewMobileBatchBarProps) {
  const { t } = useI18n();
  const portalRoot = useWebShellPortalRoot();
  const [moreOpen, setMoreOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const pendingActionRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (moreOpen || !pendingActionRef.current) return undefined;
    const action = pendingActionRef.current;
    pendingActionRef.current = null;
    const timer = window.setTimeout(action, 0);
    return () => window.clearTimeout(timer);
  }, [moreOpen]);

  const runSheetAction = (action: () => void) => {
    pendingActionRef.current = action;
    setMoreOpen(false);
  };

  const renderSheetButton = ({
    key,
    icon,
    label,
    disabled,
    title,
    destructive,
    dataAttr,
    onClick,
  }: {
    key: string;
    icon: ReactNode;
    label: string;
    disabled?: boolean;
    title?: string;
    destructive?: boolean;
    dataAttr: Record<string, string>;
    onClick: () => void;
  }) => (
    <button
      key={key}
      type="button"
      disabled={disabled}
      title={title}
      className={cx(
        styles.sheetActionButton,
        destructive && styles.sheetActionDestructive,
      )}
      onClick={() => {
        if (disabled) return;
        runSheetAction(onClick);
      }}
      {...dataAttr}
    >
      <span className={styles.sheetActionIcon}>{icon}</span>
      <span className={styles.sheetActionText}>{label}</span>
    </button>
  );

  const stopDisabled = batchBusy || cancellableCount === 0;
  const releaseDisabled = batchBusy || releasableCount === 0;
  const openTitle =
    selectedCount > MAX_SPLIT_PANES
      ? t('sessionsOverview.splitLimit', { max: MAX_SPLIT_PANES })
      : t('sessionsOverview.openInTabHint');

  return (
    <>
      <div
        className={styles.batchBar}
        role="toolbar"
        aria-label={t('sessionsOverview.mobile.selectionBar')}
        data-web-shell-overview-mobile-batch-bar
      >
        <Button
          type="button"
          variant="outline"
          className={styles.actionButton}
          disabled={stopDisabled}
          title={
            cancellableCount > 0
              ? t('sessionsOverview.bulkStopHint', {
                  count: cancellableCount,
                })
              : t('sessionsOverview.actionUnavailable')
          }
          data-web-shell-overview-mobile-batch-stop
          onClick={onStop}
        >
          {cancellableCount > 0 && cancellableCount < selectedCount
            ? t('sessionsOverview.bulkStopCount', {
                count: cancellableCount,
              })
            : t('sessionsOverview.bulkStop')}
        </Button>
        {modelControls && (
          <div className={styles.modelSlot}>{modelControls}</div>
        )}
        <Button
          ref={moreButtonRef}
          type="button"
          variant="outline"
          className={styles.moreButton}
          disabled={selectedCount === 0}
          aria-label={t('sessionsOverview.mobile.moreBatchActions')}
          title={t('sessionsOverview.mobile.moreBatchActions')}
          aria-haspopup="dialog"
          aria-expanded={moreOpen}
          data-web-shell-overview-mobile-batch-more
          onClick={() => setMoreOpen(true)}
        >
          <MoreHorizontalIcon size={18} aria-hidden="true" />
        </Button>
      </div>

      <Drawer
        open={moreOpen}
        onOpenChange={setMoreOpen}
        shouldScaleBackground={false}
      >
        <DrawerContent
          ref={contentRef}
          tabIndex={-1}
          aria-describedby={undefined}
          data-web-shell-overview-mobile-batch-sheet=""
          overlayProps={{ className: SHEET_Z_CLASS }}
          style={{ touchAction: 'pan-y' }}
          className={cx(SHEET_Z_CLASS, styles.sheetContent)}
          onClick={(event) => event.stopPropagation()}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            contentRef.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!hasOpenModalSurface(portalRoot)) {
              moreButtonRef.current?.focus({ preventScroll: true });
            }
          }}
        >
          <div className={styles.sheetHeader}>
            <DrawerTitle className={styles.sheetTitle}>
              {t('sessionsOverview.mobile.moreBatchActions')}
            </DrawerTitle>
            <Button
              type="button"
              variant="ghost"
              className={styles.sheetCloseButton}
              aria-label={t('common.close')}
              onClick={() => setMoreOpen(false)}
            >
              <XIcon className="size-4" aria-hidden="true" />
            </Button>
          </div>
          <div className={styles.sheetBody} data-vaul-no-drag>
            <div className={styles.sheetActionGroup} role="group">
              {renderSheetButton({
                key: 'release',
                icon: <PowerOffIcon className="size-4" aria-hidden="true" />,
                label:
                  releasableCount > 0 && releasableCount < selectedCount
                    ? t('sessionsOverview.bulkReleaseCount', {
                        count: releasableCount,
                      })
                    : t('sessionsOverview.bulkRelease'),
                disabled: releaseDisabled,
                title:
                  releasableCount > 0
                    ? t('sessionsOverview.bulkReleaseHint', {
                        count: releasableCount,
                      })
                    : t('sessionsOverview.actionUnavailable'),
                dataAttr: {
                  'data-web-shell-overview-mobile-batch-release': '',
                },
                onClick: onRelease,
              })}
              {renderSheetButton({
                key: 'archive',
                icon: <ArchiveIcon className="size-4" aria-hidden="true" />,
                label: t('sessionsOverview.bulkArchive'),
                disabled: batchBusy || !canArchive,
                title: t('sessionsOverview.bulkArchiveHint', {
                  count: selectedCount,
                }),
                dataAttr: {
                  'data-web-shell-overview-mobile-batch-archive': '',
                },
                onClick: onArchive,
              })}
              {onMove &&
                renderSheetButton({
                  key: 'move',
                  icon: (
                    <FolderSymlinkIcon className="size-4" aria-hidden="true" />
                  ),
                  label: t('sidebar.moveToWorkspace'),
                  disabled: batchBusy || movableCount === 0,
                  title:
                    movableCount > 0
                      ? t('sessionsOverview.bulkMoveHint', {
                          count: movableCount,
                        })
                      : t('sessionsOverview.actionUnavailable'),
                  dataAttr: {
                    'data-web-shell-overview-mobile-batch-move': '',
                  },
                  onClick: onMove,
                })}
              {renderSheetButton({
                key: 'delete',
                icon: <Trash2Icon className="size-4" aria-hidden="true" />,
                label: t('sessionsOverview.bulkDelete'),
                disabled: batchBusy || !canDelete,
                title: t('sessionsOverview.bulkDeleteHint', {
                  count: selectedCount,
                }),
                destructive: true,
                dataAttr: { 'data-web-shell-overview-mobile-batch-delete': '' },
                onClick: onDelete,
              })}
              {renderSheetButton({
                key: 'openTab',
                icon: (
                  <ExternalLinkIcon className="size-4" aria-hidden="true" />
                ),
                label: t('sessionsOverview.openInTab'),
                disabled: !canOpen,
                title: openTitle,
                dataAttr: {
                  'data-web-shell-overview-mobile-batch-open-tab': '',
                },
                onClick: onOpenTab,
              })}
              {onOpenSplit &&
                renderSheetButton({
                  key: 'openSplit',
                  icon: <Columns2Icon className="size-4" aria-hidden="true" />,
                  label: t('sessionsOverview.openInSplit'),
                  disabled: !canOpen,
                  title:
                    selectedCount > MAX_SPLIT_PANES
                      ? t('sessionsOverview.splitLimit', {
                          max: MAX_SPLIT_PANES,
                        })
                      : t('sessionsOverview.openInSplitHint'),
                  dataAttr: {
                    'data-web-shell-overview-mobile-batch-open-split': '',
                  },
                  onClick: onOpenSplit,
                })}
            </div>
          </div>
        </DrawerContent>
      </Drawer>
    </>
  );
}
