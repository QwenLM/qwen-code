/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import { SearchIcon, XIcon } from 'lucide-react';
import { useI18n } from '../../../i18n';
import { Button } from '../../ui/button';
import { Input } from '../../ui/input';
import { CategoryIcon } from './SettingsRow';

export function SettingsNavigation({
  categories,
  activeCategory,
  isFiltering,
  onSelectCategory,
  categoryButtonRefs,
}: {
  categories: Array<{
    id: string;
    label: string;
    count?: number;
    indicator?: ReactNode;
  }>;
  activeCategory: string;
  isFiltering: boolean;
  onSelectCategory: (categoryId: string) => void;
  categoryButtonRefs: MutableRefObject<Map<string, HTMLButtonElement>>;
}) {
  const { t } = useI18n();
  const navRef = useRef<HTMLElement | null>(null);
  const [navOverflow, setNavOverflow] = useState({ left: false, right: false });
  const categoryIdsKey = categories.map((category) => category.id).join('\0');

  const updateNavOverflow = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;
    if (nav.scrollWidth <= nav.clientWidth + 1) {
      setNavOverflow((prev) =>
        prev.left || prev.right ? { left: false, right: false } : prev,
      );
      return;
    }
    const first = nav.firstElementChild;
    const last = nav.lastElementChild;
    if (!first || !last) return;
    const navRect = nav.getBoundingClientRect();
    // Compare against the content box, not the border box: the nav's inline
    // padding would otherwise swallow any overflow smaller than the padding
    // and hide the cue while the strip is still scrollable.
    const style = window.getComputedStyle(nav);
    const contentLeft =
      navRect.left + (Number.parseFloat(style.paddingLeft) || 0);
    const contentRight =
      navRect.right - (Number.parseFloat(style.paddingRight) || 0);
    const firstRect = first.getBoundingClientRect();
    const lastRect = last.getBoundingClientRect();
    const left = Math.min(firstRect.left, lastRect.left) < contentLeft - 1;
    const right = Math.max(firstRect.right, lastRect.right) > contentRight + 1;
    setNavOverflow((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    updateNavOverflow();
    nav.addEventListener('scroll', updateNavOverflow, { passive: true });
    const observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(updateNavOverflow)
        : undefined;
    observer?.observe(nav);
    // Observe the pills too: a UI-language switch widens every label without
    // changing the nav's own box or the category ids, so only the buttons'
    // resize reveals the new overflow.
    for (const button of categoryButtonRefs.current.values()) {
      observer?.observe(button);
    }
    return () => {
      nav.removeEventListener('scroll', updateNavOverflow);
      observer?.disconnect();
    };
  }, [categoryIdsKey, updateNavOverflow, categoryButtonRefs]);

  useEffect(() => {
    if (!activeCategory) return;
    const button = categoryButtonRefs.current.get(activeCategory);
    if (button && typeof button.scrollIntoView === 'function') {
      button.scrollIntoView({ inline: 'center', block: 'nearest' });
    }
    updateNavOverflow();
  }, [activeCategory, categoryIdsKey, updateNavOverflow, categoryButtonRefs]);

  return (
    <div className="relative flex min-h-0 min-w-0 flex-col border-e border-border bg-muted/20 max-md:border-e-0 max-md:border-b">
      <nav
        ref={navRef}
        className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-3 max-md:flex-row max-md:items-center max-md:gap-1.5 max-md:overflow-x-auto max-md:overflow-y-hidden max-md:px-3 max-md:py-1.5 max-md:scroll-px-3"
        aria-label={t('settings.title')}
      >
        {categories.map((category) => (
          <Button
            key={category.id}
            ref={(node) => {
              if (node) categoryButtonRefs.current.set(category.id, node);
              else categoryButtonRefs.current.delete(category.id);
            }}
            type="button"
            variant={
              !isFiltering && category.id === activeCategory
                ? 'secondary'
                : 'ghost'
            }
            size="sm"
            aria-current={
              !isFiltering && category.id === activeCategory
                ? 'page'
                : undefined
            }
            className="w-full justify-start gap-2 px-2.5 max-md:min-h-11 max-md:w-auto max-md:shrink-0 max-md:px-3"
            onClick={() => onSelectCategory(category.id)}
          >
            <CategoryIcon category={category.id} />
            <span className="min-w-0 flex-1 truncate text-start">
              {category.label}
            </span>
            {category.indicator}
            {category.count !== undefined && (
              <span className="text-xs tabular-nums text-muted-foreground">
                {category.count}
              </span>
            )}
          </Button>
        ))}
      </nav>
      {navOverflow.left && (
        <div
          aria-hidden="true"
          data-nav-scroll-cue="left"
          className="pointer-events-none absolute inset-y-0 left-0 z-10 hidden w-7 bg-gradient-to-r from-background to-transparent max-md:block"
        />
      )}
      {navOverflow.right && (
        <div
          aria-hidden="true"
          data-nav-scroll-cue="right"
          className="pointer-events-none absolute inset-y-0 right-0 z-10 hidden w-7 bg-gradient-to-l from-background to-transparent max-md:block"
        />
      )}
    </div>
  );
}

export function SettingsSearch({
  searchQuery,
  onSearchQueryChange,
}: {
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <div className="relative min-w-[200px] max-w-sm flex-1">
      <SearchIcon
        className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
        aria-hidden="true"
      />
      <Input
        ref={inputRef}
        type="text"
        role="searchbox"
        value={searchQuery}
        placeholder={t('settings.search.placeholder')}
        aria-label={t('settings.search.ariaLabel')}
        className="h-8 ps-8 pe-8 text-sm"
        onChange={(event) => onSearchQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (
            event.nativeEvent.isComposing ||
            event.nativeEvent.keyCode === 229
          ) {
            return;
          }
          if (event.key === 'Escape' && searchQuery) {
            event.preventDefault();
            event.stopPropagation();
            event.nativeEvent.stopPropagation();
            onSearchQueryChange('');
          }
        }}
      />
      {searchQuery && (
        <button
          type="button"
          aria-label={t('settings.search.clear')}
          className="absolute end-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            onSearchQueryChange('');
            inputRef.current?.focus();
          }}
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
