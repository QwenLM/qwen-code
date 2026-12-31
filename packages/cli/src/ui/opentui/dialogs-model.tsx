/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI parity of the ink `/model` dialog
 * (ui/components/ModelDialog.tsx): model list with `[authType]` tags, the
 * highlighted-entry detail panel (Modality / Context Window / Base URL /
 * API Key), runtime/discontinued markers, the empty state, error box, and
 * the original footer hint. Esc closes; in auxiliary modes (fast/voice/
 * vision/compaction/image) ← closes too — both straight from the original.
 * Model switching/persisting is the backend's job: `onSelect` receives the
 * row's selection key unchanged.
 */

import { useMemo, useState } from 'react';
import { useModelSearch } from '../hooks/use-model-search.js';
import { useKeyboard } from '@opentui/react';
import { C } from './theme.js';
import { t } from '../../i18n/index.js';
import { toOriginalKey } from './key-map.js';
import type {
  InputModalities,
  AuthType,
  AvailableModel,
} from '@qwen-code/qwen-code-core';
import {
  DialogFrame,
  DialogSelect,
  FooterHint,
  useDialogSelect,
  type DialogListItem,
} from './dialogs-shared.js';

export const MAX_MODEL_ITEMS_TO_SHOW = 18;

/**
 * Height-cap parity of the ink ModelDialog: non-list chrome to reserve when
 * capping the visible model rows — outer border (2) + outer padding (2) +
 * title (1) + search row + gap (2) + compact 2-row metadata panel + gap (3) +
 * footer (2).
 */
export const MODEL_DIALOG_FIXED_ROWS = 12;
export const MODEL_OPTION_ROW_HEIGHT = 1;
export const MODEL_OPTION_ROW_HEIGHT_WITH_DESCRIPTION = 2;

function isCompactModelDialog(
  availableTerminalHeight: number | undefined,
  hasDescriptions: boolean,
  errorMessageRows: number,
): boolean {
  const rowHeight = hasDescriptions
    ? MODEL_OPTION_ROW_HEIGHT_WITH_DESCRIPTION
    : MODEL_OPTION_ROW_HEIGHT;
  return (
    availableTerminalHeight !== undefined &&
    availableTerminalHeight <
      MODEL_DIALOG_FIXED_ROWS + 2 * rowHeight + errorMessageRows
  );
}

/** Parity of the ink dialog's `maxModelItemsToShow` computation. */
export function computeModelDialogMaxItems(
  availableTerminalHeight: number | undefined,
  hasDescriptions: boolean,
  errorMessageRows: number,
): number {
  if (availableTerminalHeight === undefined) {
    return MAX_MODEL_ITEMS_TO_SHOW;
  }
  const rowHeight = hasDescriptions
    ? MODEL_OPTION_ROW_HEIGHT_WITH_DESCRIPTION
    : MODEL_OPTION_ROW_HEIGHT;
  const fixedRows =
    MODEL_DIALOG_FIXED_ROWS -
    (isCompactModelDialog(
      availableTerminalHeight,
      hasDescriptions,
      errorMessageRows,
    )
      ? 7
      : 0);
  return Math.max(
    1,
    Math.min(
      MAX_MODEL_ITEMS_TO_SHOW,
      Math.floor(
        (availableTerminalHeight - fixedRows - errorMessageRows) / rowHeight,
      ),
    ),
  );
}

export const ADVISOR_OFF_OPTION = '$advisor-off';

export type ModelDialogMode =
  | 'primary'
  | 'fast'
  | 'advisor'
  | 'voice'
  | 'vision'
  | 'compaction'
  | 'image'
  | 'video';

/** Parity of `formatModalities` in ModelDialog.tsx. */
export function formatModalities(modalities?: InputModalities): string {
  if (!modalities) return t('text-only');
  const parts: string[] = [];
  if (modalities.image) parts.push(t('image'));
  if (modalities.pdf) parts.push(t('pdf'));
  if (modalities.audio) parts.push(t('audio'));
  if (modalities.video) parts.push(t('video'));
  if (parts.length === 0) return t('text-only');
  return `${t('text')} · ${parts.join(' · ')}`;
}

/** Parity of `maskApiKey` in ModelDialog.tsx. */
export function maskApiKey(apiKey: string | undefined): string {
  if (!apiKey) return `(${t('not set')})`;
  const trimmed = apiKey.trim();
  if (trimmed.length === 0) return `(${t('not set')})`;
  if (trimmed.length <= 6) return '***';
  const head = trimmed.slice(0, 3);
  const tail = trimmed.slice(-4);
  return `${head}…${tail}`;
}

/** Parity of `formatContextWindow` in ModelDialog.tsx. */
export function formatContextWindow(size?: number): string {
  if (!size) return `(${t('unknown')})`;
  return `${size.toLocaleString('en-US')} tokens`;
}

export function formatCompactContextWindow(size?: number): string {
  if (!size) return `(${t('unknown')} context)`;
  if (size >= 1_000_000) {
    const m = size / 1_000_000;
    const rounded = Math.round(m);
    const label = Math.abs(m - rounded) < 0.06 ? rounded : Number(m.toFixed(1));
    return `${label}M context`;
  }
  if (size >= 1_000) {
    return `${Math.round(size / 1_000)}K context`;
  }
  return `${size} context`;
}

export {
  buildModelSelectionKey,
  parseModelSelectionKey,
  encodeAuxModelSelector,
  encodeAuxModelSelector as encodeVisionModelSelector,
} from '../models/model-selection.js';

/** Parity of the ModelDialog title line. */
export function modelDialogTitle(
  mode: ModelDialogMode,
  persistScope?: 'workspace' | 'user',
): string {
  const base =
    mode === 'voice'
      ? t('Select Voice Model')
      : mode === 'vision'
        ? t('Select Vision Model')
        : mode === 'compaction'
          ? t('Select Compaction Model')
          : mode === 'video'
            ? t('Select Video Model')
            : mode === 'image'
              ? t('Select Image Model')
              : mode === 'advisor'
                ? t('Select Advisor Model')
                : mode === 'fast'
                  ? t('Select Fast Model')
                  : t('Select Model');
  const suffix =
    persistScope === 'workspace'
      ? t(' (this project)')
      : persistScope === 'user'
        ? t(' (global)')
        : '';
  return base + suffix;
}

export interface OpenTuiModelEntry extends DialogListItem<string> {
  authType: string;
  /** model.label — the human display name. */
  label: string;
  modelId: string;
  description?: string;
  isRuntime?: boolean;
  isQwenOAuth?: boolean;
  modalities?: InputModalities;
  contextWindowSize?: number;
  baseUrl?: string;
  envKey?: string;
  /** The registry entry behind this row (selection-time validation parity). */
  model?: AvailableModel;
}

export function splitModelOptionDisplay(entry: OpenTuiModelEntry): {
  primaryName: string;
  metaSuffix: string;
  statusSuffix: string;
} {
  if (entry.key === ADVISOR_OFF_OPTION) {
    return { primaryName: entry.label, metaSuffix: '', statusSuffix: '' };
  }
  const bracketMatch = entry.label.match(/^\[([^\]]+)\]\s*(.+)$/);
  const providerTag = bracketMatch?.[1]?.trim();
  const primaryName = bracketMatch?.[2]?.trim() || entry.label;
  const idAlreadyShown =
    !entry.modelId ||
    primaryName.toLowerCase().includes(entry.modelId.toLowerCase()) ||
    entry.label.toLowerCase().includes(entry.modelId.toLowerCase());
  const metaParts: string[] = [];
  if (!idAlreadyShown) metaParts.push(entry.modelId);
  if (providerTag) metaParts.push(providerTag);
  if (
    entry.authType &&
    (!providerTag || providerTag.toLowerCase() !== entry.authType.toLowerCase())
  ) {
    metaParts.push(entry.authType);
  }
  const statusParts: string[] = [];
  if (entry.isRuntime) statusParts.push('Runtime');
  if (entry.isQwenOAuth && !entry.isRuntime)
    statusParts.push(t('Discontinued'));
  return {
    primaryName,
    metaSuffix: metaParts.join(' · '),
    statusSuffix: statusParts.join(' · '),
  };
}

/** Plain-text row title (colors are applied at render time). */
export function formatModelOptionLabel(entry: OpenTuiModelEntry): string {
  const { primaryName, metaSuffix, statusSuffix } =
    splitModelOptionDisplay(entry);
  let label = primaryName;
  if (metaSuffix) label += `  ${metaSuffix}`;
  if (statusSuffix) label += ` · ${statusSuffix}`;
  return label;
}

export interface OpenTuiModelDialogProps {
  entries: readonly OpenTuiModelEntry[];
  mode: ModelDialogMode;
  authType?: AuthType;
  persistScope?: 'workspace' | 'user';
  initialKey?: string;
  errorMessage?: string | null;
  loading?: boolean;
  onSelect: (selectionKey: string) => void;
  onClose: () => void;
  availableTerminalHeight?: number;
}

export function OpenTuiModelDialog(props: OpenTuiModelDialogProps) {
  const {
    entries: allEntries,
    mode,
    authType,
    persistScope,
    initialKey,
    errorMessage,
    loading = false,
    onSelect,
    onClose,
    availableTerminalHeight,
  } = props;

  const isAuxMode = mode !== 'primary';
  const [searchHovered, setSearchHovered] = useState(false);
  const {
    searching,
    matches,
    handleKey,
    enterSearch,
    exitSearch,
    ignoreListKey,
    hint,
    footer,
  } = useModelSearch();
  const entries = useMemo(
    () =>
      allEntries.filter((entry) =>
        matches(entry.modelId, entry.label, entry.authType),
      ),
    [allEntries, matches],
  );

  const initialIndex = initialKey
    ? Math.max(
        0,
        entries.findIndex((entry) => entry.key === initialKey),
      )
    : 0;

  // Short views omit details and padding so the list and footer still fit.
  const errorMessageRows = errorMessage
    ? 2 + errorMessage.split('\n').length
    : 0;
  const hasDescriptions = entries.some(
    (entry) =>
      typeof entry.description === 'string' &&
      entry.description.trim().length > 0,
  );
  const compact = isCompactModelDialog(
    availableTerminalHeight,
    hasDescriptions,
    errorMessageRows,
  );
  const maxItemsToShow = computeModelDialogMaxItems(
    availableTerminalHeight,
    hasDescriptions,
    errorMessageRows,
  );

  const list = useDialogSelect({
    items: entries,
    initialIndex,
    focused: !loading,
    numbers: !searching,
    ignoreKey: ignoreListKey,
    // The original intentionally omits the ▲/▼ arrows; window only.
    maxItemsToShow,
    onSelect: (key) => onSelect(key),
  });

  const hasModels = allEntries.length > 0;
  useKeyboard((raw) => {
    const key = toOriginalKey(raw);
    if (
      (key.name === 'escape' && (!hasModels || !exitSearch())) ||
      (isAuxMode && key.name === 'left')
    ) {
      onClose();
    } else if (hasModels && !loading) {
      handleKey(key);
    }
  });

  const highlightedEntry = entries[list.activeIndex];
  const totalCount = allEntries.length;
  const countLabel = searching
    ? `${entries.length} / ${totalCount} ${totalCount === 1 ? 'model' : 'models'}`
    : `${entries.length} ${entries.length === 1 ? 'model' : 'models'}`;

  return (
    <DialogFrame bodyLayout={{ compact, border: true }}>
      <box flexDirection="row" justifyContent="space-between" width="100%">
        <text fg={C.text} attributes={1}>
          {modelDialogTitle(mode, persistScope)}
        </text>
        {hasModels && <text fg={C.dim}>{countLabel}</text>}
      </box>

      {loading && <text fg={C.dim}>{t('Loading models from provider…')}</text>}

      {!hasModels ? (
        <box flexDirection="column" marginTop={1}>
          <text fg={C.yellow}>
            {t(
              'No models available for the current authentication type ({{authType}}).',
              { authType: authType ? String(authType) : t('(none)') },
            )}
          </text>
          <box marginTop={1}>
            <text fg={C.dim}>
              {t(
                'Please configure models in settings.modelProviders or use environment variables.',
              )}
            </text>
          </box>
        </box>
      ) : (
        <box flexDirection="column">
          <box
            marginBottom={compact ? 0 : 1}
            backgroundColor={searchHovered ? C.hover : undefined}
            onMouseOver={() => setSearchHovered(true)}
            onMouseOut={() => setSearchHovered(false)}
            onMouseUp={enterSearch}
          >
            <text
              fg={searching || searchHovered ? C.text : C.dim}
              wrapMode="none"
            >
              {hint(entries.length)}
            </text>
          </box>
          <DialogSelect
            items={entries}
            activeIndex={list.activeIndex}
            scrollOffset={list.scrollOffset}
            maxItemsToShow={maxItemsToShow}
            showNumbers={!searching}
            focused={!loading}
            highlightStyle="palette"
            onHover={list.setActiveIndex}
            onSelectIndex={list.selectIndex}
            onWheel={(direction) =>
              list.setActiveIndex(
                list.activeIndexRef.current + (direction === 'down' ? 1 : -1),
              )
            }
            renderLabel={(item, { isSelected, titleColor }) => {
              const { primaryName, metaSuffix, statusSuffix } =
                splitModelOptionDisplay(item);
              const isCurrent = Boolean(initialKey) && item.key === initialKey;
              return (
                <box flexDirection="column" width="100%">
                  <box
                    flexDirection="row"
                    justifyContent="space-between"
                    width="100%"
                  >
                    <box flexDirection="row" flexShrink={1}>
                      <text
                        fg={isCurrent ? C.green : titleColor}
                        attributes={isSelected || isCurrent ? 1 : 0}
                        wrapMode="none"
                      >
                        {primaryName}
                      </text>
                      {statusSuffix ? (
                        <text fg={C.yellow}>{` · ${statusSuffix}`}</text>
                      ) : null}
                    </box>
                    {metaSuffix ? (
                      <box flexShrink={0} marginLeft={2}>
                        <text fg={C.dim} wrapMode="none">
                          {metaSuffix}
                        </text>
                      </box>
                    ) : null}
                  </box>
                  {item.description && (
                    <text fg={C.dim}>{item.description}</text>
                  )}
                </box>
              );
            }}
          />
        </box>
      )}

      {highlightedEntry &&
        highlightedEntry.key !== ADVISOR_OFF_OPTION &&
        !compact && (
          <box
            flexDirection="column"
            marginTop={1}
            paddingX={1}
            backgroundColor={C.surface ?? C.hover}
          >
            {highlightedEntry.isQwenOAuth && !highlightedEntry.isRuntime && (
              <text fg={C.yellow} wrapMode="none">
                ⚠ {t('Discontinued — switch to Coding Plan or API Key')}
              </text>
            )}
            <text fg={C.secondary ?? C.dim} wrapMode="none">
              {mode === 'video'
                ? `${t('Video API')} · ${highlightedEntry.model?.videoProtocol ?? t('(not set)')}`
                : `${formatCompactContextWindow(highlightedEntry.contextWindowSize)} · ${formatModalities(highlightedEntry.modalities)}`}
            </text>
            {!highlightedEntry.isQwenOAuth &&
              highlightedEntry.authType !== 'qwen-subscription' && (
                <text fg={C.dim} wrapMode="none">
                  {`${highlightedEntry.baseUrl ?? t('(default)')} · ${highlightedEntry.envKey ?? t('(not set)')}`}
                </text>
              )}
          </box>
        )}

      {errorMessage && (
        <box marginTop={1} paddingX={1}>
          <text fg={C.red}>× {errorMessage}</text>
        </box>
      )}

      {compact ? (
        <box marginTop={0}>
          <text fg={C.dim}>{footer}</text>
        </box>
      ) : (
        <FooterHint text={footer} />
      )}
    </DialogFrame>
  );
}
