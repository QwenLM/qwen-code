/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI /hooks: a health and enable/disable manager for configured hooks,
 * moving from events to matchers to hooks to one hook's details, like the
 * ink HooksManagementDialog. The rows come from core `buildHooksListing`, so
 * they carry the registry's real enabled state and include the hooks skills,
 * `/goal` and the SDK registered for this session.
 */

import { useMemo, useRef } from 'react';
import wrapAnsi from 'wrap-ansi';
import type { ScrollBoxRenderable } from '@opentui/core';
import { useKeyboard, useTerminalDimensions } from '@opentui/react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  HooksConfigSource,
  HookType,
  type HookEventName,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  buildHooksListing,
  describeHookConfig,
  type HooksListing,
  type HooksListingDisabledReason,
  type HooksListingRow,
} from '@qwen-code/qwen-code-core/hooks/hooks-listing.js';
import { isLegacyMillisecondHookTimeout } from '@qwen-code/qwen-code-core/hooks/hook-timeout.js';
import type { LoadedSettings } from '../../config/settings.js';
import { t } from '../../i18n/index.js';
import {
  DISPLAY_HOOK_EVENTS,
  getHookShortDescription,
  supportsMatchers,
} from '../components/hooks/constants.js';
import { normalizeMatcher } from '../components/hooks/matcherGrouping.js';
import { formatSourceLabel } from '../components/hooks/sourceLabels.js';
import { toOriginalKey } from './key-map.js';
import {
  DialogFrame,
  DialogSelect,
  FooterHint,
  dialogContentWidth,
  useDialogSelect,
  type DialogListItem,
} from './dialogs-shared.js';
import {
  chromeRows,
  regionListWindow,
  scrollDialogLayout,
  selectionWindow,
  wrappedRows,
} from './dialogs-core.js';

import { clampDialogHeight } from '../utils/layoutUtils.js';
import {
  clipToWidth,
  getCachedStringWidth,
  sanitizeTerminalLine,
  truncateToWidth,
} from '../utils/textUtils.js';
import { readHooksEnabled } from './dialogs-misc.js';
import { C } from './theme.js';
import {
  collectManagedHooks,
  computeHookKey,
  disabledEntryUnion,
  findManagedHookForRuntimeRow,
  toDisplayableHookConfig,
} from '../../config/hook-management.js';
import { useBatchSafeState } from './batch-cursor.js';
import { inspectHookHealth } from '../../config/hook-health.js';
import type { HookHealthStatus } from '../../config/hook-health.js';

const MAX_ROWS = 12;
const DETAIL_LABEL_WIDTH = 18;

function DetailText({
  value,
  width,
  dim = false,
  bold = false,
}: {
  value: string;
  width: number;
  dim?: boolean;
  bold?: boolean;
}) {
  return (
    <box width={width} flexDirection="column" flexShrink={0}>
      {/* Separate physical rows avoid native multiline Text losing its tail when scrolled. */}
      {wrapAnsi(value, width, { hard: true, trim: false })
        .split('\n')
        .map((line, index) => (
          <text
            key={index}
            height={1}
            flexShrink={0}
            fg={dim ? C.dim : C.text}
            attributes={bold ? 1 : 0}
          >
            {line}
          </text>
        ))}
    </box>
  );
}

export type HooksDialogView =
  | { step: 'events' }
  | { step: 'matchers'; event: HookEventName }
  | { step: 'handlers'; event: HookEventName; matcher?: string }
  | { step: 'detail'; event: HookEventName; matcher?: string; index: number };

export interface HookEventSummary {
  event: HookEventName;
  count: number;
  description: string;
}

export interface HookMatcherSummary {
  matcher: string;
  count: number;
}

export function summarizeHookEvents(
  rows: readonly HooksListingRow[],
): HookEventSummary[] {
  return DISPLAY_HOOK_EVENTS.map((event) => ({
    event,
    count: rows.filter((row) => row.eventName === event).length,
    description: getHookShortDescription(event),
  }));
}

/** Matcher groups of one event, in the order they first appear. */
export function summarizeHookMatchers(
  rows: readonly HooksListingRow[],
  event: HookEventName,
): HookMatcherSummary[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.eventName !== event) continue;
    const matcher = normalizeMatcher(row.matcher);
    counts.set(matcher, (counts.get(matcher) ?? 0) + 1);
  }
  return [...counts].map(([matcher, count]) => ({ matcher, count }));
}

/** The hooks under an event, narrowed to one matcher group when given. */
export function selectHookRows(
  rows: readonly HooksListingRow[],
  event: HookEventName,
  matcher?: string,
): HooksListingRow[] {
  return rows.filter(
    (row) =>
      row.eventName === event &&
      (matcher === undefined || normalizeMatcher(row.matcher) === matcher),
  );
}

/** Enter on an event: events without matcher support skip the matcher step. */
export function openHookEvent(event: HookEventName): HooksDialogView {
  return supportsMatchers(event)
    ? { step: 'matchers', event }
    : { step: 'handlers', event };
}

/** Esc walks back one step; undefined means close the dialog. */
export function previousHooksDialogView(
  view: HooksDialogView,
): HooksDialogView | undefined {
  switch (view.step) {
    case 'events':
      return undefined;
    case 'matchers':
      return { step: 'events' };
    case 'handlers':
      return view.matcher === undefined
        ? { step: 'events' }
        : { step: 'matchers', event: view.event };
    case 'detail':
      return { step: 'handlers', event: view.event, matcher: view.matcher };
    default: {
      const exhaustive: never = view;
      void exhaustive;
      return undefined;
    }
  }
}

export function hooksBannerText(listing: HooksListing): string | undefined {
  if (listing.safeMode) {
    return t('Safe mode is on, so no hooks run in this session.');
  }
  if (listing.bareMode) {
    return t('Bare mode is on, so no hooks run in this session.');
  }
  if (listing.allDisabled) {
    return t('All hooks are disabled by the disableAllHooks setting.');
  }
  return undefined;
}

/**
 * Timeout with its unit: function hooks count milliseconds, command hooks
 * still read 1000 or more as legacy milliseconds, everything else seconds.
 */
export function formatHookTimeout(row: HooksListingRow): string {
  const timeout = row.timeout;
  if (typeof timeout !== 'number') return String(timeout);
  if (row.hookType === HookType.Function) return `${timeout} ms`;
  if (
    row.hookType === HookType.Command &&
    isLegacyMillisecondHookTimeout(timeout)
  ) {
    return `${timeout} ms`;
  }
  return `${timeout} s`;
}

function literalLabel(hookType: HookType): string {
  switch (hookType) {
    case HookType.Http:
      return t('URL:');
    case HookType.Prompt:
      return t('Prompt:');
    default:
      return t('Command:');
  }
}

/** The Status value for a row: enabled, or disabled with the reason. */
export function hookStatusText(row: HooksListingRow): string {
  if (row.enabled) return t('enabled');
  return row.disabledReason
    ? disabledReasonText(row.disabledReason)
    : t('disabled');
}

export interface ResolvedHooksRowIdentity {
  key: string;
  name?: string;
  configDisabled?: boolean;
}

function rowDetailExtras(
  row: HooksListingRow,
  disabledByListRows: ReadonlySet<HooksListingRow>,
): Array<[label: string, value: string]> {
  const extras: Array<[string, string]> = [];
  if (disabledByListRows.has(row)) {
    // The registry's own Status field is already in hookDetailFields; name
    // the persisted switch by its config key so the two cannot be confused.
    extras.push(['hooks.disabled:', t('disabled (hooks.disabled)')]);
  }
  return extras;
}

function disabledReasonText(reason: HooksListingDisabledReason): string {
  switch (reason) {
    case 'bareMode':
      return t('disabled (bare mode)');
    case 'safeMode':
      return t('disabled (safe mode)');
    case 'allHooksDisabled':
      return t('disabled (disableAllHooks)');
    case 'untrusted':
      return t('disabled (folder not trusted)');
    case 'pendingApproval':
      return t('disabled (not approved)');
    case 'rejected':
      return t('disabled (rejected)');
    case 'settingsDisabled':
      return t('disabled (persistently disabled in settings)');
    case 'registryDisabled':
      return t('disabled (turned off for this session)');
    case 'autoMuted':
      return t('disabled (auto-muted after repeated failures)');
    default: {
      const exhaustive: never = reason;
      void exhaustive;
      return t('disabled');
    }
  }
}

export function hookDetailFields(
  row: HooksListingRow,
): Array<[label: string, value: string]> {
  const fields: Array<[string, string]> = [[t('Event:'), row.eventName]];
  if (supportsMatchers(row.eventName)) {
    fields.push([t('Matcher:'), normalizeMatcher(row.matcher)]);
  }
  fields.push([t('Type:'), row.hookType]);
  fields.push([t('Source:'), formatSourceLabel(row.source)]);
  fields.push([t('Status:'), hookStatusText(row)]);
  fields.push([t('Key:'), row.hookKey]);
  if (row.muteMessage) fields.push([t('Mute:'), row.muteMessage]);
  if (row.health && row.health.status !== 'ok' && row.health.message) {
    fields.push([t('Health:'), row.health.message]);
  }
  if (row.name) fields.push([t('Name:'), row.name]);
  if (row.description) fields.push([t('Desc:'), row.description]);
  if (row.commandText !== undefined) {
    fields.push([literalLabel(row.hookType), row.commandText]);
  }
  if (row.timeout !== undefined) {
    fields.push([t('Timeout:'), formatHookTimeout(row)]);
  }
  if (row.statusMessage) {
    fields.push([t('Status message:'), row.statusMessage]);
  }
  if (row.condition) fields.push([t('Condition:'), row.condition]);
  const options = [
    row.runsInBackground ? t('runs in background') : undefined,
    row.runsOnce ? t('runs once') : undefined,
    row.sequential ? t('sequential') : undefined,
  ].filter((option): option is string => option !== undefined);
  if (options.length > 0) fields.push([t('Options:'), options.join(', ')]);
  if (row.skillRoot) fields.push([t('Skill:'), row.skillRoot]);
  return fields;
}

function hookCountLabel(count: number): string {
  return count === 1
    ? t('{{count}} hook', { count: String(count) })
    : t('{{count}} hooks', { count: String(count) });
}

function emptyListing(settings: LoadedSettings): HooksListing {
  return {
    rows: [],
    allDisabled: !readHooksEnabled(undefined, settings),
    safeMode: false,
    bareMode: false,
  };
}

export interface OpenTuiHooksDialogProps {
  config?: Config;
  settings: LoadedSettings;
  onClose: () => void;
  /** Optional line under the title, for a status such as a reload. */
  notice?: string;
  /** The popup region's row budget; every list step windows from it. */
  availableTerminalHeight?: number;
  /** Persists one hook's switch and reloads; the mount owns the notice. */
  onToggleHook?: (
    row: HooksListingRow,
    resolvedIdentity?: ResolvedHooksRowIdentity,
  ) => void | Promise<void>;
  /** Bumped after a toggle so the listing re-reads without losing the step. */
  refreshToken?: number;
}

export function OpenTuiHooksDialog({
  config,
  settings,
  onClose,
  notice,
  availableTerminalHeight,
  onToggleHook,
  refreshToken,
}: OpenTuiHooksDialogProps) {
  const managedHooks = useMemo(
    () =>
      typeof settings.forScope === 'function' &&
      typeof settings.getSystemHooks === 'function' &&
      typeof settings.getUserHooks === 'function'
        ? collectManagedHooks(settings).hooks
        : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refreshToken invalidates an in-place LoadedSettings update
    [settings, refreshToken],
  );
  // A snapshot for the life of the dialog, refreshed in place after a toggle.
  // Probe health and resolve authoritative settings identity on the raw row
  // before display normalization strips invalid names or string timeouts.
  const { listing, healthByRow, identityByRow } = useMemo(
    () => {
      const result = config
        ? buildHooksListing(config)
        : emptyListing(settings);
      const health = new Map<HooksListingRow, HookHealthStatus>();
      const identities = new Map<HooksListingRow, ResolvedHooksRowIdentity>();
      const rows = result.rows.map((row) => {
        const matched = findManagedHookForRuntimeRow(managedHooks, row);
        let normalized = toDisplayableHookConfig(row.config);
        const authoritativeName =
          matched !== undefined
            ? matched.name
            : typeof row.name === 'string'
              ? row.name
              : undefined;
        const authoritativeKey =
          matched?.key ??
          computeHookKey(row.config, row.eventName, row.matcher);
        if (authoritativeName === undefined && normalized.name !== undefined) {
          const copy = { ...normalized };
          delete copy.name;
          normalized = copy;
        }
        const configDisabled =
          matched?.disabledByConfig === true ||
          ('enabled' in row.config &&
            (row.config as { enabled?: unknown }).enabled === false);
        const displayRow: HooksListingRow = {
          ...row,
          hookKey: authoritativeKey,
          config: normalized,
          name: authoritativeName,
          displayText: describeHookConfig(normalized),
        };
        health.set(displayRow, inspectHookHealth(row.config));
        identities.set(displayRow, {
          key: authoritativeKey,
          ...(authoritativeName !== undefined
            ? { name: authoritativeName }
            : {}),
          ...(configDisabled ? { configDisabled: true } : {}),
        });
        return displayRow;
      });
      return {
        listing: { ...result, rows },
        healthByRow: health,
        identityByRow: identities,
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refreshToken invalidates the snapshot after a toggle wrote the settings in place
    [config, settings, refreshToken, managedHooks],
  );
  const globalDisabledEntries = useMemo(
    () => disabledEntryUnion(settings, HooksConfigSource.User),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- same invalidation trigger as the listing above
    [settings, refreshToken],
  );
  const projectDisabledEntries = useMemo(
    () => disabledEntryUnion(settings, HooksConfigSource.Project),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- same invalidation trigger as the listing above
    [settings, refreshToken],
  );
  const disabledByListRows = useMemo(
    () =>
      new Set(
        listing.rows.filter((row) => {
          const identity = identityByRow.get(row);
          if (!identity) return false;
          const entries =
            row.source === HooksConfigSource.Project || row.trustGated === true
              ? projectDisabledEntries
              : globalDisabledEntries;
          return (
            entries.has(identity.key) ||
            (identity.name !== undefined &&
              identity.name !== '' &&
              entries.has(identity.name))
          );
        }),
      ),
    [
      listing.rows,
      globalDisabledEntries,
      projectDisabledEntries,
      identityByRow,
    ],
  );
  const {
    value: view,
    ref: viewRef,
    setValue: setView,
  } = useBatchSafeState<HooksDialogView>({ step: 'events' });

  const events = useMemo(
    () => summarizeHookEvents(listing.rows),
    [listing.rows],
  );
  const eventItems = useMemo<Array<DialogListItem<HookEventName>>>(
    () =>
      events.map((summary) => ({ key: summary.event, value: summary.event })),
    [events],
  );

  const matcherEvent = view.step === 'matchers' ? view.event : undefined;
  const matchers = useMemo(
    () =>
      matcherEvent === undefined
        ? []
        : summarizeHookMatchers(listing.rows, matcherEvent),
    [listing.rows, matcherEvent],
  );
  const matcherItems = useMemo<Array<DialogListItem<string>>>(
    () =>
      matchers.map((group) => ({ key: group.matcher, value: group.matcher })),
    [matchers],
  );

  const handlerEvent =
    view.step === 'handlers' || view.step === 'detail' ? view.event : undefined;
  const handlerMatcher =
    view.step === 'handlers' || view.step === 'detail'
      ? view.matcher
      : undefined;
  const handlerRows = useMemo(
    () =>
      handlerEvent === undefined
        ? []
        : selectHookRows(listing.rows, handlerEvent, handlerMatcher),
    [listing.rows, handlerEvent, handlerMatcher],
  );
  const handlerItems = useMemo<Array<DialogListItem<number>>>(
    () => handlerRows.map((_, index) => ({ key: String(index), value: index })),
    [handlerRows],
  );

  const regionHeight = clampDialogHeight(availableTerminalHeight);
  const { width } = useTerminalDimensions();
  const contentWidth = dialogContentWidth(width);
  const noticeRows = notice
    ? notice
        .split('\n')
        .reduce((rows, line) => rows + wrappedRows(line, contentWidth), 0)
    : 0;
  const banner = hooksBannerText(listing);
  const bannerRows = banner ? 1 + wrappedRows(banner, contentWidth) : 0;
  // The events step's read-only note wraps (95 columns at full width), so it
  // is charged by the row, like the notice and the banner.
  const eventsNoteRows = wrappedRows(
    t('To add or modify hooks, edit settings.json directly or ask Qwen Code.'),
    contentWidth,
  );
  // Every chrome text run is measured at the content width instead of
  // charged a flat row: the header's count, the step titles and — in the
  // handlers step — the user-supplied matcher all wrap on narrow terminals,
  // and a flat constant pays for one row where two paint.
  const total = listing.rows.length;
  const countText =
    total === 1
      ? t('{{count}} hook configured', { count: String(total) })
      : t('{{count}} hooks configured', { count: String(total) });
  const headerRows = wrappedRows(`${t('Hooks')} · ${countText}`, contentWidth);
  const matchersHeaderRows =
    matcherEvent === undefined
      ? 1
      : wrappedRows(`${matcherEvent} - ${t('Matchers')}`, contentWidth);
  const handlersHeaderRows =
    handlerEvent === undefined
      ? 2
      : wrappedRows(
          handlerMatcher === undefined
            ? handlerEvent
            : `${handlerEvent} - ${t('Matcher:')} ${sanitizeTerminalLine(handlerMatcher)}`,
          contentWidth,
        ) + wrappedRows(getHookShortDescription(handlerEvent), contentWidth);
  // The rows no run can wrap into: the frame (4), the body's margin row (1),
  // the list's margin row (1) and the footer hint's margin (1). The footer
  // hint is charged the rows it wraps into at the content width, like the
  // header, the notice and the banner.
  const footerText =
    view.step === 'events'
      ? t('Enter to select · Esc to cancel')
      : view.step === 'detail'
        ? t('Space or d to toggle · Esc to go back')
        : view.step === 'handlers'
          ? t('Space or d to toggle · Enter to select · Esc to go back')
          : t('Enter to select · Esc to go back');
  const listChrome = (measuredRows: number) => ({
    fixed: 7,
    runs: [{ text: footerText, width: contentWidth }],
    measuredRows,
  });
  const eventsChrome = listChrome(
    headerRows + noticeRows + bannerRows + eventsNoteRows,
  );
  const matchersChrome = listChrome(
    headerRows + matchersHeaderRows + noticeRows + bannerRows,
  );
  const handlersChrome = listChrome(
    headerRows + handlersHeaderRows + noticeRows + bannerRows,
  );
  const detailChrome = {
    ...listChrome(headerRows + noticeRows + bannerRows),
    fixed: 6,
  };
  const currentChrome =
    view.step === 'events'
      ? eventsChrome
      : view.step === 'matchers'
        ? matchersChrome
        : view.step === 'handlers' ||
            (view.step === 'detail' && !handlerRows[view.index])
          ? handlersChrome
          : detailChrome;
  const bodyLayout = scrollDialogLayout(
    regionHeight,
    chromeRows(currentChrome),
    MAX_ROWS,
  );
  const windowFor = (chrome: typeof eventsChrome, count: number) =>
    regionListWindow(
      regionHeight,
      bodyLayout.compact ? { fixed: bodyLayout.border ? 2 : 0 } : chrome,
      count,
      MAX_ROWS,
    );
  const eventsWindow = windowFor(eventsChrome, eventItems.length);
  const matchersWindow = windowFor(matchersChrome, matcherItems.length);
  const handlersWindow = windowFor(handlersChrome, handlerItems.length);
  const bodyScroll = useRef<ScrollBoxRenderable>(null);
  // Every list row is charged one physical row in the windows above, so each
  // label's runs clip to the columns the row actually owns: the content width
  // minus DialogSelect's indicator and number columns.
  const labelBudget = (itemCount: number) =>
    Math.max(0, contentWidth - 4 - String(itemCount).length);
  const eventSelect = useDialogSelect({
    items: eventItems,
    focused: view.step === 'events',
    maxItemsToShow: eventsWindow.maxItemsToShow,
    onSelect: (event) => setView(openHookEvent(event)),
  });
  const matcherSelect = useDialogSelect({
    items: matcherItems,
    focused: view.step === 'matchers',
    resyncKey: `matchers:${matcherEvent ?? ''}`,
    maxItemsToShow: matchersWindow.maxItemsToShow,
    onSelect: (matcher) => {
      if (matcherEvent !== undefined) {
        setView({ step: 'handlers', event: matcherEvent, matcher });
      }
    },
  });
  const handlerSelect = useDialogSelect({
    items: handlerItems,
    focused: view.step === 'handlers',
    resyncKey: `handlers:${handlerEvent ?? ''}:${handlerMatcher ?? ''}`,
    maxItemsToShow: handlersWindow.maxItemsToShow,
    onSelect: (index) => {
      if (handlerEvent !== undefined) {
        setView({
          step: 'detail',
          event: handlerEvent,
          matcher: handlerMatcher,
          index,
        });
      }
    },
  });

  useKeyboard((key) => {
    const original = toOriginalKey(key);
    const { name } = original;
    if (bodyScroll.current) {
      const scroll = bodyScroll.current;
      if (name === 'up') scroll.scrollBy(-1);
      if (name === 'down') scroll.scrollBy(1);
      if (name === 'pageup') scroll.scrollBy(-bodyLayout.bodyRows);
      if (name === 'pagedown') scroll.scrollBy(bodyLayout.bodyRows);
      if (name === 'home') scroll.scrollTo(0);
      if (name === 'end') scroll.scrollTo(scroll.scrollHeight);
    }
    if (
      (name === 'd' || name === 'space') &&
      !original.ctrl &&
      !original.meta
    ) {
      const currentView = viewRef.current;
      if (currentView.step === 'handlers') {
        // Match Enter: a burst must commit a row in the painted window.
        const index = handlerSelect.activeIndexRef.current;
        const painted = selectionWindow(
          handlerSelect.scrollOffset,
          handlerItems.length,
          handlersWindow.maxItemsToShow,
        );
        if (index < painted.start || index >= painted.end) return;
      }
      const row =
        currentView.step === 'handlers'
          ? handlerRows[handlerSelect.activeIndexRef.current]
          : currentView.step === 'detail'
            ? handlerRows[currentView.index]
            : undefined;
      if (row) {
        void onToggleHook?.(row, identityByRow.get(row));
        return;
      }
    }
    if (name !== 'escape') return;
    const previous = previousHooksDialogView(viewRef.current);
    if (previous) {
      setView(previous);
    } else {
      onClose();
    }
  });

  const wheel =
    (
      select: {
        activeIndexRef: Readonly<{ current: number }>;
        highlightIndex: (index: number) => void;
      },
      length: number,
    ) =>
    (direction: 'up' | 'down') =>
      select.highlightIndex(
        Math.max(
          0,
          Math.min(
            length - 1,
            select.activeIndexRef.current + (direction === 'down' ? 1 : -1),
          ),
        ),
      );

  const renderEvents = () => (
    <box flexDirection="column">
      {!bodyLayout.compact ? (
        <text fg={C.dim}>
          {t(
            'To add or modify hooks, edit settings.json directly or ask Qwen Code.',
          )}
        </text>
      ) : null}
      <box marginTop={bodyLayout.compact ? 0 : 1} flexDirection="column">
        <DialogSelect
          items={eventItems}
          activeIndex={eventSelect.activeIndex}
          scrollOffset={eventSelect.scrollOffset}
          maxItemsToShow={eventsWindow.maxItemsToShow}
          showScrollArrows={eventsWindow.showScrollArrows}
          focused={view.step === 'events'}
          onHover={eventSelect.highlightIndex}
          onWheel={wheel(eventSelect, eventItems.length)}
          onSelectIndex={eventSelect.selectIndex}
          renderLabel={(item, context) => {
            const summary = events.find((entry) => entry.event === item.value);
            const budget = labelBudget(eventItems.length);
            const nameRun = clipToWidth(item.value, budget);
            const countRun =
              summary && summary.count > 0
                ? clipToWidth(
                    ` (${summary.count})`,
                    Math.max(0, budget - getCachedStringWidth(nameRun)),
                  )
                : '';
            const descriptionRun = truncateToWidth(
              `  ${summary?.description ?? ''}`,
              Math.max(
                0,
                budget -
                  getCachedStringWidth(nameRun) -
                  getCachedStringWidth(countRun),
              ),
            );
            return (
              <box flexDirection="row">
                <text fg={context.titleColor}>{nameRun}</text>
                {countRun ? <text fg={C.green}>{countRun}</text> : null}
                {descriptionRun ? (
                  <text fg={C.dim}>{descriptionRun}</text>
                ) : null}
              </box>
            );
          }}
        />
      </box>
    </box>
  );

  const renderEmpty = (message: string) => (
    <scrollbox
      ref={bodyScroll}
      key={`empty-${width}-${bodyLayout.bodyRows}-${bodyLayout.compact}`}
      height={bodyLayout.bodyRows}
      flexShrink={1}
      stickyScroll={false}
    >
      <DetailText value={message} width={Math.max(1, contentWidth - 1)} dim />
      <DetailText
        value={t('To add hooks, edit settings.json directly or ask Qwen.')}
        width={Math.max(1, contentWidth - 1)}
        dim
      />
    </scrollbox>
  );

  const renderMatchers = (event: HookEventName) => (
    <box flexDirection="column">
      {!bodyLayout.compact ? (
        <text fg={C.text}>{`${event} - ${t('Matchers')}`}</text>
      ) : null}
      <box marginTop={bodyLayout.compact ? 0 : 1} flexDirection="column">
        {matcherItems.length === 0 ? (
          renderEmpty(t('No hooks configured for this event.'))
        ) : (
          <DialogSelect
            items={matcherItems}
            activeIndex={matcherSelect.activeIndex}
            scrollOffset={matcherSelect.scrollOffset}
            maxItemsToShow={matchersWindow.maxItemsToShow}
            showScrollArrows={matchersWindow.showScrollArrows}
            focused={view.step === 'matchers'}
            onHover={matcherSelect.highlightIndex}
            onWheel={wheel(matcherSelect, matcherItems.length)}
            onSelectIndex={matcherSelect.selectIndex}
            renderLabel={(item, context) => {
              const group = matchers.find(
                (entry) => entry.matcher === item.value,
              );
              const budget = labelBudget(matcherItems.length);
              const nameRun = clipToWidth(
                sanitizeTerminalLine(item.value),
                budget,
              );
              const countRun = truncateToWidth(
                `  · ${hookCountLabel(group?.count ?? 0)}`,
                Math.max(0, budget - getCachedStringWidth(nameRun)),
              );
              return (
                <box flexDirection="row">
                  <text fg={context.titleColor}>{nameRun}</text>
                  {countRun ? <text fg={C.dim}>{countRun}</text> : null}
                </box>
              );
            }}
          />
        )}
      </box>
    </box>
  );

  const renderHandlers = (event: HookEventName, matcher?: string) => (
    <box flexDirection="column">
      {!bodyLayout.compact ? (
        <>
          <text fg={C.text}>
            {matcher === undefined
              ? event
              : `${event} - ${t('Matcher:')} ${sanitizeTerminalLine(matcher)}`}
          </text>
          <text fg={C.dim}>{getHookShortDescription(event)}</text>
        </>
      ) : null}
      <box marginTop={bodyLayout.compact ? 0 : 1} flexDirection="column">
        {handlerItems.length === 0 ? (
          renderEmpty(
            matcher === undefined
              ? t('No hooks configured for this event.')
              : t('No hooks configured for this matcher.'),
          )
        ) : (
          <DialogSelect
            items={handlerItems}
            activeIndex={handlerSelect.activeIndex}
            scrollOffset={handlerSelect.scrollOffset}
            maxItemsToShow={handlersWindow.maxItemsToShow}
            showScrollArrows={handlersWindow.showScrollArrows}
            focused={view.step === 'handlers'}
            onHover={handlerSelect.highlightIndex}
            onWheel={wheel(handlerSelect, handlerItems.length)}
            onSelectIndex={handlerSelect.selectIndex}
            renderLabel={(item, context) => {
              const row = handlerRows[item.value];
              if (!row) return <text fg={context.titleColor}>{''}</text>;
              const type = row.runsInBackground
                ? `${row.hookType} async`
                : row.hookType;
              const budget = labelBudget(handlerItems.length);
              const health = healthByRow.get(row);
              const healthRun =
                health && health.status !== 'ok' ? `[${health.status}] ` : '';
              const mainRun = clipToWidth(
                sanitizeTerminalLine(
                  `[${type}] ${healthRun}${row.displayText}`,
                ),
                budget,
              );
              const sourceRun = clipToWidth(
                `  · ${formatSourceLabel(row.source)}`,
                Math.max(0, budget - getCachedStringWidth(mainRun)),
              );
              const listDisabled = disabledByListRows.has(row);
              // The registry's reason wins when it already disables the row;
              // the persisted switch is shown only for a row it still runs.
              const disabledLabel = !row.enabled
                ? t('disabled')
                : listDisabled
                  ? t('disabled (hooks.disabled)')
                  : '';
              const disabledRun = disabledLabel
                ? truncateToWidth(
                    `  ${disabledLabel}`,
                    Math.max(
                      0,
                      budget -
                        getCachedStringWidth(mainRun) -
                        getCachedStringWidth(sourceRun),
                    ),
                  )
                : '';
              return (
                <box flexDirection="row">
                  <text fg={context.titleColor}>{mainRun}</text>
                  {sourceRun ? <text fg={C.dim}>{sourceRun}</text> : null}
                  {disabledRun ? (
                    <text fg={C.yellow}>{disabledRun}</text>
                  ) : null}
                </box>
              );
            }}
          />
        )}
      </box>
    </box>
  );

  const renderDetail = (row: HooksListingRow) => {
    const detailedRow: HooksListingRow = {
      ...row,
      health: healthByRow.get(row) ?? row.health,
    };
    // The native scrollbox reserves one column for its vertical scrollbar.
    const scrollContentWidth = Math.max(1, contentWidth - 1);
    const stacked = scrollContentWidth < DETAIL_LABEL_WIDTH + 2;
    const valueWidth = stacked
      ? scrollContentWidth
      : scrollContentWidth - DETAIL_LABEL_WIDTH;
    return (
      <scrollbox
        ref={bodyScroll}
        key={`detail-${width}-${bodyLayout.bodyRows}-${bodyLayout.compact}`}
        height={bodyLayout.bodyRows}
        flexShrink={1}
        stickyScroll={false}
      >
        {!bodyLayout.compact ? (
          <DetailText
            value={t('Hook details')}
            width={scrollContentWidth}
            bold
          />
        ) : null}
        {[
          ...hookDetailFields(detailedRow),
          ...rowDetailExtras(row, disabledByListRows),
        ].map(([label, value]) => (
          <box
            key={label}
            flexDirection={stacked ? 'column' : 'row'}
            flexShrink={0}
          >
            <DetailText
              value={label}
              width={stacked ? scrollContentWidth : DETAIL_LABEL_WIDTH}
              dim
            />
            <DetailText value={value} width={valueWidth} />
          </box>
        ))}
        <box marginTop={1}>
          <DetailText
            value={t('Press Space or d to toggle this hook.')}
            width={scrollContentWidth}
            dim
          />
        </box>
        <box marginTop={1}>
          <DetailText
            value={t(
              'To modify or remove this hook, edit settings.json directly or ask Qwen to help.',
            )}
            width={scrollContentWidth}
            dim
          />
        </box>
      </scrollbox>
    );
  };

  let body;
  let footer: string;
  switch (view.step) {
    case 'events':
      body = renderEvents();
      footer = footerText;
      break;
    case 'matchers':
      body = renderMatchers(view.event);
      footer = footerText;
      break;
    case 'handlers':
      body = renderHandlers(view.event, view.matcher);
      footer = footerText;
      break;
    case 'detail': {
      const row = handlerRows[view.index];
      body = row ? renderDetail(row) : renderHandlers(view.event, view.matcher);
      footer = footerText;
      break;
    }
    default: {
      const exhaustive: never = view;
      void exhaustive;
      body = null;
      footer = '';
    }
  }

  return (
    <DialogFrame bodyLayout={bodyLayout}>
      {!bodyLayout.compact ? (
        <>
          <text>
            <span fg={C.accent} attributes={1}>
              {t('Hooks')}
            </span>
            <span fg={C.dim}>{` · ${countText}`}</span>
          </text>
          {notice
            ? notice.split('\n').map((line, index) => (
                <text key={`notice-${index}`} fg={C.dim}>
                  {line}
                </text>
              ))
            : null}
          {banner ? (
            <box marginTop={1}>
              <text fg={C.yellow}>{banner}</text>
            </box>
          ) : null}
        </>
      ) : null}
      <box marginTop={bodyLayout.compact ? 0 : 1} flexDirection="column">
        {body}
      </box>
      {!bodyLayout.compact ? <FooterHint text={footer} /> : null}
    </DialogFrame>
  );
}
