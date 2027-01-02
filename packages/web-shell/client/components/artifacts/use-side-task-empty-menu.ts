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
  hasMoreSideTasks = false,
  sideTaskListError,
  sideTaskArchiveLoadFailed,
  sideTaskArchiveRetrying,
  restoring,
  tabs,
  overloadPaused,
  sideTaskEntryDisabled,
  sessionKey,
  open,
  setOpen,
  onOpen,
}: {
  items: readonly string[];
  sideTaskAvailable: boolean;
  canCreateSideTask: boolean;
  sideTasks: readonly SideTaskListItem[];
  archivedSideTasks: readonly SideTaskListItem[];
  hasMoreSideTasks?: boolean;
  sideTaskListError?: SideTaskListError;
  sideTaskArchiveLoadFailed: boolean;
  sideTaskArchiveRetrying: boolean;
  restoring: boolean;
  tabs: readonly unknown[];
  overloadPaused: boolean;
  sideTaskEntryDisabled: boolean;
  sessionKey?: string;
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
    hasMoreSideTasks ||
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
  const focusWasInsideRef = useRef<{
    sessionKey?: string;
    inside: boolean;
  }>({ sessionKey, inside: false });
  const sessionKeyRef = useRef(sessionKey);
  const sessionChanged = sessionKeyRef.current !== sessionKey;
  useEffect(() => {
    if (!sessionChanged) return;
    sessionKeyRef.current = sessionKey;
    setOpen(false);
  }, [sessionChanged, sessionKey, setOpen]);
  useEffect(() => {
    if (typeof document === 'undefined' || typeof Element === 'undefined')
      return;
    const isEntry = (node: EventTarget | null | undefined) =>
      node instanceof Element &&
      node.closest('[data-side-task-entry]') !== null;
    const deepActiveElement = (): Element | null => {
      let active: Element | null = document.activeElement;
      while (active?.shadowRoot?.activeElement) {
        active = active.shadowRoot.activeElement;
      }
      return active;
    };
    const setFocusInside = (inside: boolean) => {
      focusWasInsideRef.current = { sessionKey, inside };
    };
    const onFocusIn = () => {
      setFocusInside(isEntry(deepActiveElement()));
    };
    const onPointerDown = (event: Event) => {
      const target =
        event
          .composedPath()
          .find((node): node is Element => node instanceof Element) ??
        event.target;
      if (!isEntry(target)) setFocusInside(false);
    };
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [sessionKey]);
  useEffect(() => {
    // Radix does not call onOpenChange(false) when the trigger is replaced.
    if (!menuMounted && open) setOpen(false);
    const visibleOpen = menuMounted && open;
    if (visibleOpen && !wasOpenRef.current && !listFailed) onOpen?.();
    wasOpenRef.current = visibleOpen;
  }, [menuMounted, onOpen, open, setOpen, listFailed]);
  const shouldFocusEntry =
    !sessionChanged &&
    focusWasInsideRef.current.sessionKey === sessionKey &&
    focusWasInsideRef.current.inside;
  return {
    showSideTaskMenuItems,
    hasSideTaskMenu,
    listError,
    retryItem,
    shouldFocusEntry,
    entryKey:
      shouldFocusEntry && sideTaskEntryDisabled
        ? 'sideTask-waiting'
        : 'sideTask',
  };
}
