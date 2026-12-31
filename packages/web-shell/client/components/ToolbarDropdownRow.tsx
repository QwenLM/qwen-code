/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, useMemo, useState } from 'react';
import type {
  ComponentProps,
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
} from 'react';
import type { DaemonReasoningControls } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  WebShellModelPickerContext,
  WebShellModelPickerItemContext,
  WebShellModelPickerOptions,
} from '../model-picker';
import type { WebShellUnavailableModelTooltipMount } from '../unavailableModels';
import { channelAliasFor, validChannelKey } from '../utils/model-channel';
import { resolveModelVendor } from '../utils/modelVendor';
import { ChannelAlias, ModelChannel } from './ModelChannel';
import { ModelChannelsEnabledContext } from '../ModelChannelsEnabledContext';
import { ModelPickerContent } from './ModelPickerContent';
import {
  formatModelHealthMetric,
  type WebShellModelRouteHealth,
} from './model-health';
import { buildModelRowTitle, ModelHealthMetaRow } from './ModelHealthBadge';
import type { ModelShortcutItem } from './model-shortcuts';
import { ModelVendorIcon } from './ModelVendorIcon';
import { UnavailableModelTooltip } from './UnavailableModelTooltip';
import type { ToolbarDropdownItem } from './toolbarDropdown';
import styles from './ChatEditor.module.css';

export function ModelIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M12 3.5 19.4 7.8v8.4L12 20.5l-7.4-4.3V7.8L12 3.5Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <path
        d="m8.2 9.7 3.8 2.2 3.8-2.2M12 11.9v4.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="m3 8.3 3.1 3.1L13 4.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      data-web-shell-unavailable-model-lock=""
    >
      <rect
        x="3.5"
        y="7"
        width="9"
        height="7"
        rx="1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <path
        d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

export interface DropdownItem extends ToolbarDropdownItem, ModelShortcutItem {
  hostModelId?: string;
  description?: string;
  reasoningPreview?: DaemonReasoningControls;
  icon?: ReactNode;
  disabled?: boolean;
  tooltip?: string;
  danger?: boolean;
  authType?: string;
  baseUrl?: string;
  envKey?: string;
}

export type ModelPickerContext = Omit<
  WebShellModelPickerContext,
  'overlayContainer'
>;

export function ToolbarDropdownRow({
  item,
  activeId,
  hasRichItems,
  hasCheckItems,
  onSelect,
  itemTooltipMount,
  itemTooltipSide,
  modelPicker,
  pickerContext,
  overlayRoot,
  hoverCardManaged,
  reasoningLabel,
  health,
  mobileSheet,
  language = '',
  onHoverRow,
  onFocusRow,
  onClearHover,
  onRowKeyDown,
}: {
  item: DropdownItem;
  activeId: string;
  hasRichItems: boolean;
  hasCheckItems: boolean;
  onSelect: (id: string) => void;
  itemTooltipMount?: WebShellUnavailableModelTooltipMount;
  itemTooltipSide?: ComponentProps<typeof UnavailableModelTooltip>['side'];
  modelPicker?: WebShellModelPickerOptions;
  pickerContext?: ModelPickerContext;
  overlayRoot: HTMLElement | null;
  hoverCardManaged?: boolean;
  reasoningLabel?: string;
  health?: WebShellModelRouteHealth;
  mobileSheet?: boolean;
  language?: string;
  onHoverRow?: (id: string, rowElement: HTMLElement) => void;
  onFocusRow?: (id: string, rowElement: HTMLElement) => void;
  onClearHover?: () => void;
  onRowKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
}) {
  const [rowElement, setRowElement] = useState<HTMLButtonElement | null>(null);
  const showModelChannels = useContext(ModelChannelsEnabledContext);
  const [customActive, setCustomActive] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const isUnavailableModel = Boolean(pickerContext) && Boolean(item.disabled);
  const selected = item.id === activeId && !isUnavailableModel;
  const hostModelId = item.hostModelId ?? item.id;
  const activeHealth = !item.disabled ? health : undefined;
  const activeHealthSummary = activeHealth
    ? formatModelHealthMetric(activeHealth, language)
    : '';
  const vendor = pickerContext
    ? resolveModelVendor({ ...item, id: hostModelId })
    : undefined;
  const entries = modelPicker?.displayContentByModelId;
  const mount =
    entries && Object.hasOwn(entries, hostModelId)
      ? entries[hostModelId]
      : undefined;
  const context = useMemo(
    () =>
      pickerContext && rowElement
        ? {
            ...pickerContext,
            model: {
              id: hostModelId,
              label: item.label,
              disabled: Boolean(item.disabled),
              tooltip: item.tooltip,
            },
            isSelected: selected,
            rowElement,
            ...(hoverCardManaged ? { hoverCardManaged: true } : {}),
            ...(reasoningLabel ? { reasoningLabel } : {}),
          }
        : undefined,
    [
      pickerContext,
      rowElement,
      hostModelId,
      item.label,
      item.disabled,
      item.tooltip,
      selected,
      hoverCardManaged,
      reasoningLabel,
    ],
  );
  const channelKey = showModelChannels
    ? validChannelKey(item.channelKey)
    : undefined;
  const channelAlias = channelKey ? channelAliasFor(channelKey) : '';
  const ariaLabel = pickerContext
    ? channelKey
      ? customActive
        ? `${item.label} ${channelAlias ? `${channelAlias} ` : ''}#${channelKey.slice(0, 8)}`
        : undefined
      : item.label
    : undefined;
  const nativeContent = channelKey ? (
    <>
      {hasRichItems && (
        <span className={styles.dropdownItemIcon}>{item.icon}</span>
      )}
      <span className={styles.dropdownItemContent}>
        {reasoningLabel ? (
          <span className={styles.dropdownItemNameRow}>
            <ModelChannel channelKey={channelKey} label={item.label} />
            <span
              className={styles.dropdownItemEffort}
              data-web-shell-model-row-effort=""
            >
              {reasoningLabel}
            </span>
          </span>
        ) : (
          <ModelChannel channelKey={channelKey} label={item.label} />
        )}
        {!pickerContext && item.description && (
          <span className={styles.dropdownItemDesc}>{item.description}</span>
        )}
      </span>
      {activeHealth && !mobileSheet && activeHealthSummary && (
        <ModelHealthMetaRow health={activeHealth} language={language} />
      )}
    </>
  ) : hasCheckItems ? (
    <>
      {hasRichItems && (
        <span className={styles.dropdownItemIcon}>{item.icon}</span>
      )}
      <span className={styles.dropdownItemContent}>
        {reasoningLabel ? (
          <span className={styles.dropdownItemNameRow}>
            <span className={styles.dropdownItemLabel}>{item.label}</span>
            <span
              className={styles.dropdownItemEffort}
              data-web-shell-model-row-effort=""
            >
              {reasoningLabel}
            </span>
          </span>
        ) : (
          <span className={styles.dropdownItemLabel}>{item.label}</span>
        )}
        {!pickerContext && item.description && (
          <span className={styles.dropdownItemDesc}>{item.description}</span>
        )}
      </span>
      {activeHealth && !mobileSheet && activeHealthSummary && (
        <ModelHealthMetaRow health={activeHealth} language={language} />
      )}
    </>
  ) : (
    item.label
  );
  const button = (
    <button
      ref={setRowElement}
      type="button"
      className={`${styles.dropdownItem} ${selected ? styles.dropdownItemActive : ''} ${item.danger ? styles.dropdownItemDanger : ''} ${customActive ? styles.modelPickerRow : ''}`}
      title={
        item.disabled || customActive
          ? undefined
          : buildModelRowTitle(item.label, activeHealth, language)
      }
      aria-label={ariaLabel}
      aria-pressed={pickerContext ? selected : undefined}
      aria-disabled={item.disabled || undefined}
      data-disabled={item.disabled ? '' : undefined}
      data-web-shell-unavailable-model={isUnavailableModel ? '' : undefined}
      data-model-id={hostModelId}
      onPointerEnter={(event) => {
        if (event.pointerType === 'touch') return;
        if (item.disabled) onClearHover?.();
        else onHoverRow?.(item.id, event.currentTarget);
      }}
      onFocus={(event) => {
        if (item.disabled) onClearHover?.();
        else onFocusRow?.(item.id, event.currentTarget);
      }}
      onKeyDown={(event) => {
        if (!item.disabled) onRowKeyDown?.(event);
      }}
      onClick={(event) => {
        if (item.disabled) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (!event.defaultPrevented) onSelect(item.id);
      }}
    >
      {pickerContext && (
        <span className={styles.modelIndicator}>
          {selected ? (
            <CheckIcon />
          ) : vendor ? (
            <ModelVendorIcon vendor={vendor} />
          ) : (
            <ModelIcon />
          )}
        </span>
      )}
      {context && (mount || customActive) ? (
        <ModelPickerContent<WebShellModelPickerItemContext>
          mount={mount}
          context={context}
          overlayRoot={overlayRoot}
          revision={entries}
          fallback={nativeContent}
          className={styles.modelPickerContent}
          onActiveChange={setCustomActive}
        />
      ) : (
        nativeContent
      )}
      {hasCheckItems && (!pickerContext || isUnavailableModel) && (
        <span className={styles.dropdownItemCheck}>
          {isUnavailableModel ? <LockIcon /> : selected ? <CheckIcon /> : null}
        </span>
      )}
    </button>
  );
  if (mobileSheet && activeHealth && activeHealthSummary && !mount) {
    const healthRow = (
      <div className={styles.mobileHealthRow}>
        {button}
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={`${activeHealthSummary} — ${buildModelRowTitle(item.label, activeHealth, language)}`}
          onClick={() => setExpanded(!expanded)}
        >
          <ModelHealthMetaRow health={activeHealth} language={language} />
        </button>
        {expanded && (
          <div
            className={styles.mobileHealthDetail}
            data-web-shell-model-health-detail=""
          >
            {buildModelRowTitle(item.label, activeHealth, language)}
          </div>
        )}
      </div>
    );
    return channelKey ? (
      <ChannelAlias key={channelKey} channelKey={channelKey}>
        {healthRow}
      </ChannelAlias>
    ) : (
      healthRow
    );
  }
  if (channelKey && !item.disabled)
    return (
      <ChannelAlias key={channelKey} channelKey={channelKey}>
        {button}
      </ChannelAlias>
    );
  return isUnavailableModel ? (
    <UnavailableModelTooltip
      enabled={!customActive}
      model={{ id: hostModelId, label: item.label, tooltip: item.tooltip }}
      mount={itemTooltipMount}
      side={itemTooltipSide}
    >
      {button}
    </UnavailableModelTooltip>
  ) : (
    button
  );
}
