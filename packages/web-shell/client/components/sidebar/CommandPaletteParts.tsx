/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { forwardRef, memo } from 'react';
import {
  ActivityIcon,
  BarChart3Icon,
  BlocksIcon,
  CalendarClockIcon,
  CornerDownLeftIcon,
  FilesIcon,
  FolderGit2Icon,
  FolderKanbanIcon,
  GitPullRequestIcon,
  InboxIcon,
  PanelsTopLeftIcon,
  PinIcon,
  PlusIcon,
  Settings2Icon,
  SlidersHorizontalIcon,
  SparklesIcon,
  TargetIcon,
  TerminalIcon,
  WorkflowIcon,
} from 'lucide-react';
import type {
  CommandPaletteFilter,
  CommandPaletteIconName,
  LocalPaletteItem,
} from './command-palette-items';
import type { PaletteTranslator } from './command-palette-i18n';

let cachedHighlightQuery: string | null = null;
let cachedHighlightPattern: RegExp | null = null;

function paletteHighlightPattern(query: string): RegExp | null {
  if (query === cachedHighlightQuery) return cachedHighlightPattern;
  const trimmed = query.trim();
  const search = trimmed.startsWith('/') ? trimmed.slice(1) : trimmed;
  cachedHighlightQuery = query;
  cachedHighlightPattern = search
    ? new RegExp(`(${search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'i')
    : null;
  return cachedHighlightPattern;
}

export function PaletteHighlight({
  text,
  query,
}: {
  text: string;
  query: string;
}) {
  const pattern = paletteHighlightPattern(query);
  if (!pattern) return text;
  const parts = text.split(pattern);
  if (parts.length === 1) return text;
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <mark
            key={index}
            className="rounded-xs bg-primary/15 px-0.5 text-inherit"
          >
            {part}
          </mark>
        ) : (
          part
        ),
      )}
    </>
  );
}

export function PaletteItemIcon({ name }: { name: CommandPaletteIconName }) {
  const className = 'size-4 shrink-0 text-muted-foreground';
  switch (name) {
    case 'new-session':
      return <PlusIcon className={className} aria-hidden="true" />;
    case 'workspace':
      return <FolderGit2Icon className={className} aria-hidden="true" />;
    case 'settings':
      return <Settings2Icon className={className} aria-hidden="true" />;
    case 'setting':
      return <SlidersHorizontalIcon className={className} aria-hidden="true" />;
    case 'skills':
      return <SparklesIcon className={className} aria-hidden="true" />;
    case 'plugins':
      return <BlocksIcon className={className} aria-hidden="true" />;
    case 'scheduled-tasks':
      return <CalendarClockIcon className={className} aria-hidden="true" />;
    case 'event-inbox':
      return <InboxIcon className={className} aria-hidden="true" />;
    case 'usage':
      return <BarChart3Icon className={className} aria-hidden="true" />;
    case 'sessions':
      return <PanelsTopLeftIcon className={className} aria-hidden="true" />;
    case 'workspaces':
      return <FolderKanbanIcon className={className} aria-hidden="true" />;
    case 'pr-watches':
      return <GitPullRequestIcon className={className} aria-hidden="true" />;
    case 'goals':
      return <TargetIcon className={className} aria-hidden="true" />;
    case 'workflows':
      return <WorkflowIcon className={className} aria-hidden="true" />;
    case 'artifacts':
      return <FilesIcon className={className} aria-hidden="true" />;
    case 'status':
      return <ActivityIcon className={className} aria-hidden="true" />;
    case 'command':
      return <TerminalIcon className={className} aria-hidden="true" />;
  }
}

export interface CommandPaletteFilterCounts {
  all: number;
  sessions: number;
  settings: number;
  commands: number;
}

const FILTER_TABS: readonly {
  id: CommandPaletteFilter;
  labelKey:
    | 'palette.filter.all'
    | 'palette.filter.sessions'
    | 'palette.filter.settings'
    | 'palette.filter.commands';
}[] = [
  { id: 'all', labelKey: 'palette.filter.all' },
  { id: 'sessions', labelKey: 'palette.filter.sessions' },
  { id: 'settings', labelKey: 'palette.filter.settings' },
  { id: 'commands', labelKey: 'palette.filter.commands' },
];

export function CommandPaletteFilterBar({
  activeFilter,
  onSelectFilter,
  counts,
  showCounts,
  pt,
}: {
  activeFilter: CommandPaletteFilter;
  onSelectFilter: (filter: CommandPaletteFilter) => void;
  counts: CommandPaletteFilterCounts;
  showCounts: boolean;
  pt: PaletteTranslator;
}) {
  return (
    <div
      role="tablist"
      aria-label={pt('palette.filter.ariaLabel')}
      data-palette-filter-bar=""
      className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border/60 px-4 py-2"
    >
      {FILTER_TABS.map((tab) => {
        const selected = activeFilter === tab.id;
        const count = counts[tab.id];
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={selected}
            data-palette-filter={tab.id}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onSelectFilter(tab.id)}
            className={`inline-flex min-h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-9 max-md:px-3 ${
              selected
                ? 'bg-accent text-foreground'
                : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
            }`}
          >
            <span>{pt(tab.labelKey)}</span>
            {showCounts && count > 0 && (
              <span className="rounded-full bg-background/80 px-1.5 py-0.5 text-[10px] leading-none tabular-nums text-muted-foreground">
                {count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function PaletteSectionHeading({ label }: { label: string }) {
  return (
    <div
      role="presentation"
      className="flex items-center justify-between px-3 pt-2.5 pb-1 text-xs font-medium text-muted-foreground first:pt-1"
    >
      <span>{label}</span>
    </div>
  );
}

export interface CommandPaletteRowProps {
  id: string;
  index: number;
  item: LocalPaletteItem;
  query: string;
  active: boolean;
  keyboardNavigating: boolean;
  pinned: boolean;
  onActivate: (item: LocalPaletteItem) => void;
  onHover: (index: number) => void;
  onTogglePin: (id: string) => void;
  pt: PaletteTranslator;
}

export const CommandPaletteRow = memo(
  forwardRef<HTMLDivElement, CommandPaletteRowProps>(function CommandPaletteRow(
    {
      id,
      index,
      item,
      query,
      active,
      keyboardNavigating,
      pinned,
      onActivate,
      onHover,
      onTogglePin,
      pt,
    },
    ref,
  ) {
    const disabled = item.kind === 'action' && Boolean(item.disabled);
    const badgeText =
      item.kind === 'setting'
        ? item.categoryLabel
        : item.kind === 'command'
          ? item.commandCategory === 'custom'
            ? pt('palette.badge.custom')
            : item.commandCategory === 'skill'
              ? pt('palette.badge.skill')
              : pt('palette.badge.command')
          : item.badge;

    const commandModeText =
      item.kind === 'command'
        ? item.autoExecute
          ? pt('palette.badge.run')
          : pt('palette.badge.insert')
        : undefined;

    return (
      <div
        ref={ref}
        id={id}
        role="option"
        aria-selected={active}
        aria-disabled={disabled || undefined}
        data-active={active ? 'true' : undefined}
        data-palette-item-id={item.id}
        data-palette-item-kind={item.kind}
        onPointerMove={(event) => {
          if (event.pointerType === 'mouse') onHover(index);
        }}
        onClick={() => {
          if (!disabled) onActivate(item);
        }}
        className={`group flex w-full items-center gap-3 rounded-lg px-3 py-2 text-start text-sm max-md:min-h-12 ${
          disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'
        } ${
          active
            ? 'bg-accent text-foreground'
            : keyboardNavigating
              ? ''
              : 'hover:bg-accent/60'
        }`}
      >
        <PaletteItemIcon name={item.icon} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate font-medium">
              <PaletteHighlight text={item.title} query={query} />
            </span>
            {item.kind === 'command' && item.argumentHint && (
              <span className="truncate font-mono text-xs text-muted-foreground max-md:hidden">
                {item.argumentHint}
              </span>
            )}
            {badgeText && (
              <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                {badgeText}
              </span>
            )}
            {commandModeText && (
              <span className="shrink-0 rounded border border-border/70 px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground max-md:hidden">
                {commandModeText}
              </span>
            )}
          </div>
          {item.description && (
            <div className="mt-0.5 truncate text-xs text-muted-foreground">
              <PaletteHighlight text={item.description} query={query} />
            </div>
          )}
        </div>
        <button
          type="button"
          aria-label={
            pinned
              ? pt('palette.unpin', { label: item.title })
              : pt('palette.pin', { label: item.title })
          }
          aria-pressed={pinned}
          title={pinned ? pt('palette.unpinTitle') : pt('palette.pinTitle')}
          data-palette-pin={item.id}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            onTogglePin(item.id);
          }}
          className={`flex size-7 shrink-0 items-center justify-center rounded-md transition-opacity focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring max-md:size-9 ${
            pinned
              ? 'text-primary opacity-100 hover:bg-background/80'
              : 'text-muted-foreground opacity-0 hover:bg-background/80 hover:text-foreground group-hover:opacity-100 group-data-[active=true]:opacity-100 [@media(hover:none),(pointer:coarse)]:opacity-100'
          }`}
        >
          <PinIcon
            className={`size-3.5 ${pinned ? 'fill-current' : ''}`}
            aria-hidden="true"
          />
        </button>
        {active && !disabled && (
          <CornerDownLeftIcon
            className="size-3.5 shrink-0 text-muted-foreground max-md:hidden"
            aria-hidden="true"
          />
        )}
      </div>
    );
  }),
);
