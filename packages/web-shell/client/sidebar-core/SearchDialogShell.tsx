/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CornerDownLeftIcon,
  LoaderCircleIcon,
  SearchIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../i18n';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
} from '../components/ui/dialog';
import { Input } from '../components/ui/input';
import styles from './SearchDialogShell.module.css';

export interface SearchDialogShellProps {
  query: string;
  onQueryChange: (value: string) => void;
  onClose: () => void;
  restoreFocus: HTMLElement | null;
  shouldRestoreFocus?: () => boolean;
  /** Optional custom dialog/input accessible label. */
  ariaLabel?: string;
  /** Optional custom search input placeholder. */
  placeholder?: string;
  /** Show the header spinner while the active source is loading. */
  loading?: boolean;
  /** Show the up/down + enter footer hints (only when a listbox is active). */
  showNavigateHints?: boolean;
  /** Ref to the dialog content element, used as a keyboard scope by callers. */
  contentRef?: RefObject<HTMLDivElement | null>;
  inputAriaControls?: string;
  inputActiveDescendant?: string;
  /** Optional filter/tab bar rendered directly below the search header. */
  filterBar?: ReactNode;
  /** Region rendered between the header and the scrollable body (progress). */
  statusRegion?: ReactNode;
  /** Optional extra footer hint items rendered alongside navigate hints. */
  footerExtraHints?: ReactNode;
  children: ReactNode;
}

/**
 * Backend-agnostic search dialog chrome: portal, focus management, IME-safe
 * Escape, the query header, a scrollable body and the keyboard-hint footer.
 * The result list, progress and failure handling are supplied by the caller so
 * the same shell serves daemon content search and managed title search without
 * either importing the other's backend.
 */
export function SearchDialogShell({
  query,
  onQueryChange,
  onClose,
  restoreFocus,
  shouldRestoreFocus,
  ariaLabel,
  placeholder,
  loading = false,
  showNavigateHints = false,
  contentRef,
  inputAriaControls,
  inputActiveDescendant,
  filterBar,
  statusRegion,
  footerExtraHints,
  children,
}: SearchDialogShellProps) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const resolvedLabel = ariaLabel ?? t('sidebar.search');
  const resolvedPlaceholder = placeholder ?? t('sidebar.searchPlaceholder');

  useEffect(() => {
    // Radix dismisses on document capture and prevents the native IME
    // cancellation. Hide a composing Escape from that listener only, then
    // restore it before the event reaches the focused input (the same shape as
    // DialogShell's preserveImeEscape).
    const preserveImeEscape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        (!event.isComposing && event.keyCode !== 229)
      ) {
        return;
      }
      Object.defineProperty(event, 'key', {
        configurable: true,
        value: 'Process',
      });
      document.addEventListener(
        'keydown',
        (currentEvent) => {
          if (currentEvent === event) Reflect.deleteProperty(event, 'key');
        },
        { capture: true, once: true },
      );
    };
    window.addEventListener('keydown', preserveImeEscape, { capture: true });
    return () =>
      window.removeEventListener('keydown', preserveImeEscape, {
        capture: true,
      });
  }, []);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        ref={contentRef}
        showCloseButton={false}
        aria-describedby={undefined}
        className="flex w-[92vw] max-w-[48rem] flex-col gap-0 overflow-hidden rounded-2xl p-0 shadow-2xl sm:max-w-[48rem]"
        // The dialog portals outside the drawer subtree. These two markers are
        // what the App-level drawer guards key on: [data-web-shell-dialog]
        // keeps touch scrolling alive, and [data-keyboard-scope] leaves Escape
        // to the dialog instead of the drawer behind it.
        data-web-shell-dialog
        data-keyboard-scope
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          inputRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (restoreFocus?.isConnected && (shouldRestoreFocus?.() ?? true)) {
            restoreFocus.focus();
          }
        }}
      >
        <DialogTitle className="sr-only">{resolvedLabel}</DialogTitle>
        <div className="flex h-16 shrink-0 items-center gap-3 border-b border-border/60 px-5">
          <SearchIcon
            className="size-5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            ref={inputRef}
            value={query}
            placeholder={resolvedPlaceholder}
            aria-label={resolvedLabel}
            autoComplete="off"
            aria-controls={inputAriaControls}
            aria-activedescendant={inputActiveDescendant}
            className="h-full rounded-none border-0 bg-transparent px-0 text-base shadow-none focus-visible:border-transparent focus-visible:ring-0 md:text-base dark:bg-transparent"
            onChange={(event) => {
              onQueryChange(event.target.value);
              listRef.current?.scrollTo?.({ top: 0 });
            }}
          />
          {loading && (
            <LoaderCircleIcon
              aria-label={t('common.loading')}
              className="size-4 shrink-0 animate-spin text-muted-foreground"
            />
          )}
          <DialogClose
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
            aria-label={t('common.close')}
          >
            <XIcon className="size-4" />
          </DialogClose>
        </div>
        {filterBar}
        {statusRegion}
        <div
          ref={listRef}
          className="h-[min(440px,60dvh)] overflow-y-auto overscroll-contain p-2"
        >
          {children}
        </div>
        <div
          className={`flex min-h-10 shrink-0 items-center gap-4 border-t border-border/60 px-5 text-[11px] text-muted-foreground ${styles.searchDialogKeyboardHints}`}
          data-web-shell-search-shortcuts=""
        >
          {showNavigateHints && (
            <>
              <span className="flex items-center gap-1">
                <ArrowUpIcon className="size-3" />
                <ArrowDownIcon className="size-3" />
                {t('sidebar.searchNavigate')}
              </span>
              <span className="flex items-center gap-1">
                <CornerDownLeftIcon className="size-3" />
                {t('sidebar.searchOpen')}
              </span>
            </>
          )}
          {footerExtraHints}
          <span className="ms-auto flex items-center gap-1.5">
            <kbd className="rounded border border-border px-1">Esc</kbd>
            {t('common.close')}
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
