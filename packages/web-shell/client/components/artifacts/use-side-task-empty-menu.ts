/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createElement, useEffect, useRef } from 'react';
import { useI18n } from '../../i18n';
import type { SideTaskListItem } from './ArtifactPanel';
import { SideTaskRetryMenuItem } from './SideTaskArchiveMenuItems';

interface SideTaskListError {
  retrying: boolean;
  retry: () => void;
}

export function useSideTaskEmptyMenu({
  items,
  sideTaskAvailable,
  canCreateSideTask,
  sideTasks,
  archivedSideTasks,
  sideTaskListError,
  sideTaskArchiveLoadFailed,
  sideTaskArchiveRetrying,
  restoring,
  tabs,
  overloadPaused,
  open,
  setOpen,
  onOpen,
}: {
  items: readonly string[];
  sideTaskAvailable: boolean;
  canCreateSideTask: boolean;
  sideTasks: readonly SideTaskListItem[];
  archivedSideTasks: readonly SideTaskListItem[];
  sideTaskListError?: SideTaskListError;
  sideTaskArchiveLoadFailed: boolean;
  sideTaskArchiveRetrying: boolean;
  restoring: boolean;
  tabs: readonly unknown[];
  overloadPaused: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  onOpen?: () => void;
}) {
  const { t } = useI18n();
  const listFailed = Boolean(sideTaskListError);
  const listError = sideTaskListError && t('sideTask.listLoadFailed');
  const hasSideTaskMenu =
    sideTasks.length > 0 ||
    archivedSideTasks.length > 0 ||
    listFailed ||
    sideTaskArchiveLoadFailed ||
    sideTaskArchiveRetrying;
  const showSideTaskMenuItems =
    items.includes('sideTask') && sideTaskAvailable && canCreateSideTask;
  const menuMounted =
    showSideTaskMenuItems && hasSideTaskMenu && !restoring && tabs.length === 0;
  const retryItem = sideTaskListError
    ? createElement(SideTaskRetryMenuItem, {
        ...sideTaskListError,
        key: 'retry',
        disabled: overloadPaused,
        error: listError,
      })
    : null;
  const wasOpenRef = useRef(false);
  const wasMountedRef = useRef(false);
  useEffect(() => {
    // Radix does not call onOpenChange(false) when the trigger is replaced.
    if (!menuMounted && open) setOpen(false);
    const visibleOpen = menuMounted && open;
    if (visibleOpen && !wasOpenRef.current && !listFailed) onOpen?.();
    wasOpenRef.current = visibleOpen;
    wasMountedRef.current = menuMounted;
  }, [menuMounted, onOpen, open, setOpen, listFailed]);
  const activeElement =
    typeof document === 'undefined' ? null : document.activeElement;
  const focusInsideEntry =
    activeElement instanceof Element &&
    activeElement.closest('[data-side-task-entry]') !== null;
  return {
    showSideTaskMenuItems,
    hasSideTaskMenu,
    listError,
    retryItem,
    shouldFocusEntry: open || (wasMountedRef.current && focusInsideEntry),
  };
}
