import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { SettingsIcon, SlidersHorizontalIcon } from 'lucide-react';
import type { ReasoningSelection } from '@qwen-code/sdk/daemon';
import type { DaemonReasoningControls } from '@qwen-code/web-shell/daemon-react-sdk';
import { useIsLargeScreen } from '../hooks/useIsLargeScreen';
import {
  isCoarsePointerDevice,
  MODEL_SHEET_QUERY,
} from '../hooks/useIsTouchComposer';
import { usePreserveImeEscape } from '../hooks/usePreserveImeEscape';
import { useI18n } from '../i18n';
import type { WebShellModelPickerOptions } from '../model-picker';
import type { WebShellUnavailableModelTooltipMount } from '../unavailableModels';
import { getReasoningRowLabel } from './ComposerReasoningControls';
import {
  ModelPickerHeaderBar,
  useModelHealthPickerState,
} from './ModelHealthBadge';
import { useModelHoverCard } from './ModelHoverCard';
import {
  isModelPickerOverlayEvent,
  ModelPickerContent,
  useModelPickerOverlays,
} from './ModelPickerContent';
import {
  ModelRefreshError,
  type ModelRefreshState,
} from './ModelRefreshControl';
import { ModelShortcutRow, ModelShortcutRows } from './ModelShortcuts';
import {
  ToolbarDropdownRow,
  type DropdownItem,
  type ModelPickerContext,
} from './ToolbarDropdownRow';
import { ToolbarPopoverTooltip } from './ToolbarPopoverTooltip';
import type { WebShellModelRouteHealth } from './model-health';
import {
  aliasItems,
  isChannelAliasInput,
  useChannelAliasRevision,
} from './model-picker-alias';
import { filterToolbarDropdownItems } from './toolbarDropdown';
import { Button } from './ui/button';
import { Drawer, DrawerContent, DrawerTitle, DrawerTrigger } from './ui/drawer';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import type { SelectionResult } from './use-composer-effort';
import {
  useDesktopModelReveal,
  type useComposerHover,
} from './use-composer-hover';
import styles from './ChatEditor.module.css';

export interface ToolbarModeMenuAction {
  readonly label: string;
  readonly count?: number;
  readonly disabled?: boolean;
  readonly onSelect: () => void;
}

export function ToolbarPopover({
  open,
  items,
  activeId,
  onOpenChange,
  onSelect,
  trigger,
  tooltip,
  modelRefresh,
  modelHealthById,
  onConnectModel,
  recentChoices,
  reasoningControls,
  currentReasoning,
  effortBusy = false,
  onSelectEffort,
  compact = false,
  modePopover = false,
  modeMenuAction,
  onSelectCloseAutoFocus,
  itemTooltipMount,
  modelPicker,
  pickerContext,
  hover,
}: {
  hover?: ReturnType<typeof useComposerHover>['hover']['model'];
  open: boolean;
  items: DropdownItem[];
  activeId: string;
  onOpenChange: (open: boolean) => void;
  onSelect: (id: string, source?: 'sheet') => void;
  trigger: ReactNode;
  tooltip?: ReactNode;
  modelRefresh?: ModelRefreshState;
  modelHealthById?: ReadonlyMap<string, WebShellModelRouteHealth>;
  onConnectModel?: () => void;
  recentChoices?: ReactNode;
  reasoningControls?: ReactNode;
  currentReasoning?: DaemonReasoningControls;
  effortBusy?: boolean;
  onSelectEffort?: (
    modelId: string,
    value: ReasoningSelection,
  ) => SelectionResult;
  compact?: boolean;
  modePopover?: boolean;
  modeMenuAction?: ToolbarModeMenuAction;
  onSelectCloseAutoFocus?: () => void;
  itemTooltipMount?: WebShellUnavailableModelTooltipMount;
  modelPicker?: WebShellModelPickerOptions;
  pickerContext?: ModelPickerContext;
}) {
  const { t, language, isRtl } = useI18n();
  const channelsOn = useChannelAliasRevision();
  const [searchQuery, setSearchQuery] = useState('');
  usePreserveImeEscape(open);
  // Touch and narrow viewports open toolbar pickers (model and approval mode)
  // as bottom sheets instead of anchored popovers.
  const mobileSheet = useIsLargeScreen(MODEL_SHEET_QUERY);
  const [collisionBoundary, setCollisionBoundary] =
    useState<HTMLElement | null>(null);
  const selectionRef = useRef(false);
  const handoffRef = useRef(false);
  const escapeRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const sheetBodyRef = useRef<HTMLDivElement>(null);
  const sheetFooterRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [popoverElement, setPopoverElement] = useState<HTMLDivElement | null>(
    null,
  );
  useLayoutEffect(() => {
    if (!open || mobileSheet) return;
    selectionRef.current = handoffRef.current = escapeRef.current = false;
    setCollisionBoundary(
      triggerRef.current?.closest<HTMLElement>('[data-web-shell-root]') ?? null,
    );
  }, [open, mobileSheet]);
  const searchable = Boolean(pickerContext) && items.length > 8;
  const hoverEnabled = !mobileSheet && open && Boolean(pickerContext);
  const scopeKey = JSON.stringify([
    pickerContext?.sessionId,
    pickerContext?.workspaceId,
    pickerContext?.workspaceCwd,
    pickerContext?.daemonBaseUrl,
  ]);
  const hasPickerContent = Boolean(
    modelPicker?.mountHeader ||
      modelPicker?.displayContentByModelId ||
      modelPicker?.mountItemDetails,
  );
  const overlayRoot = useModelPickerOverlays(hasPickerContent && open);
  const manageModels = modelPicker?.onManageModels;
  const isHostOverlayEvent = (event: Event) =>
    isModelPickerOverlayEvent(overlayRoot, event);
  const hasRichItems =
    !pickerContext && items.some((item) => item.description || item.icon);
  const searchableItems = searchable ? aliasItems(items, channelsOn) : items;
  const filteredItems = searchable
    ? filterToolbarDropdownItems(searchableItems, searchQuery)
    : items;
  const { sortMode, hasModelHealth, visibleItems, hoverItems, toggleSortMode } =
    useModelHealthPickerState(
      items,
      filteredItems,
      open ? modelHealthById : undefined,
      language,
      hoverEnabled,
    );
  const touchSizing = mobileSheet && isCoarsePointerDevice();
  const hoverCard = useModelHoverCard({
    hoverEnabled,
    visibleItems: hoverItems,
    activeId,
    currentReasoning,
    effortBusy,
    modelPicker,
    pickerContext,
    overlayRoot,
    scopeKey,
    popoverElement,
    collisionBoundary,
    isRtl,
    onSelectEffort,
    popoverHoverContent: hover?.content,
  });
  useDesktopModelReveal(popoverElement, hoverEnabled);

  useEffect(() => {
    if (!open || !searchable) setSearchQuery('');
  }, [open, searchable]);

  useEffect(() => {
    if (!mobileSheet || !open) return;
    // Keep the software keyboard closed when the drawer mounts.
    queueMicrotask(() => sheetBodyRef.current?.focus());
  }, [mobileSheet, open]);

  const hasCheckItems = hasRichItems || Boolean(pickerContext);
  const pickerHeader = pickerContext && modelPicker?.mountHeader && (
    <ModelPickerContent
      key={scopeKey}
      mount={modelPicker.mountHeader}
      context={pickerContext}
      overlayRoot={overlayRoot}
      revision={modelPicker}
      className={`${styles.modelPickerContent} shrink-0`}
    />
  );
  const positioned = useRef(false);
  useLayoutEffect(() => {
    if (!open || !mobileSheet) positioned.current = false;
  }, [open, mobileSheet]);
  const renderDropdownItem = (item: DropdownItem, previous?: DropdownItem) => {
    const rowReasoning =
      !pickerContext || item.disabled
        ? undefined
        : item.id === activeId
          ? currentReasoning
          : item.reasoningPreview;
    const reasoningLabel = rowReasoning
      ? getReasoningRowLabel(rowReasoning, t)
      : undefined;
    return (
      <ModelShortcutRow
        key={JSON.stringify([scopeKey, item.id])}
        item={item}
        previous={previous}
        mobile={touchSizing}
      >
        <ToolbarDropdownRow
          item={item}
          activeId={activeId}
          hasRichItems={hasRichItems}
          hasCheckItems={hasCheckItems}
          onSelect={(id) => {
            selectionRef.current = true;
            hoverCard.dismissHoverCard();
            if (mobileSheet && !modePopover) {
              setSearchQuery('');
              sheetFooterRef.current?.focus();
              onSelect(id, 'sheet');
              return;
            }
            onSelect(id);
          }}
          itemTooltipMount={itemTooltipMount}
          itemTooltipSide={mobileSheet ? 'top' : undefined}
          modelPicker={modelPicker}
          pickerContext={pickerContext}
          overlayRoot={overlayRoot}
          hoverCardManaged={Boolean(
            !mobileSheet && modelPicker?.mountItemDetails,
          )}
          reasoningLabel={reasoningLabel}
          mobileSheet={mobileSheet}
          health={modelHealthById?.get(item.id)}
          language={language}
          {...hoverCard.rowHoverProps}
        />
      </ModelShortcutRow>
    );
  };
  const dropdownItems = (
    <div
      ref={(list) => {
        if (!list || !open || !mobileSheet || modePopover || positioned.current)
          return;
        const row = list.querySelector<HTMLElement>(
          '[data-model-id][aria-pressed="true"]',
        );
        if (!row || searchQuery) return;
        // The drawer portal and its rows can mount separately. Position once per opening.
        positioned.current = true;
        const bounds = list.getBoundingClientRect();
        const selected = row.getBoundingClientRect();
        if (selected.top < bounds.top || selected.bottom > bounds.bottom) {
          list.scrollTop +=
            selected.top -
            bounds.top -
            (list.clientHeight - selected.height) / 2;
        }
      }}
      className={`${styles.dropdownList} ${hasRichItems ? styles.dropdownRich : pickerContext ? styles.dropdownCheck : ''}`}
      data-desktop-model-list={pickerContext && !mobileSheet ? '' : undefined}
      onScroll={hoverEnabled ? hoverCard.handleListScroll : undefined}
    >
      {modelRefresh?.refresh && modelRefresh.error && (
        <div className="flex shrink-0 items-center gap-2 px-2 [overflow-wrap:anywhere]">
          <ModelRefreshError state={modelRefresh} />
          <Button
            size="sm"
            variant="outline"
            data-web-shell-model-sheet-retry={mobileSheet ? '' : undefined}
            onClick={() => void modelRefresh.refresh?.()}
          >
            {t('common.retry')}
          </Button>
        </div>
      )}
      {mobileSheet && pickerHeader}
      <ModelShortcutRows
        items={visibleItems}
        recentChoices={
          searchQuery || sortMode === 'health' ? undefined : recentChoices
        }
        pickerContext={Boolean(pickerContext)}
        renderItem={renderDropdownItem}
      />
      {visibleItems.length === 0 &&
        pickerContext &&
        (onConnectModel && !searchQuery ? (
          <Button
            type="button"
            variant="ghost"
            className="w-full"
            onClick={() => {
              onOpenChange(false);
              onConnectModel();
            }}
          >
            {t('auth.connectModel')}
          </Button>
        ) : (
          <div className={styles.dropdownEmpty} role="status">
            {searchQuery
              ? t('model.noMatch', { query: searchQuery })
              : t('model.none')}
          </div>
        ))}
    </div>
  );
  // iOS zooms the page when a focused field is under 16px. The sheet also
  // opens on landscape tablets, which still match the Input's md: shrink to
  // text-sm, so the touch field holds text-base at every breakpoint. The
  // sheet doubles as the popover in narrow desktop windows, where a mouse
  // wants the compact field and its spell-check, so gate on the pointer too.
  const touchSearchField = touchSizing;
  const list = (
    <>
      {!mobileSheet && pickerHeader}
      <ModelPickerHeaderBar
        searchable={searchable}
        searchInputRef={searchInputRef}
        searchQuery={searchQuery}
        searchPlaceholder={t('model.search')}
        touchSearchField={touchSearchField}
        onSearchChange={setSearchQuery}
        hasModelHealth={hasModelHealth}
        sortMode={sortMode}
        touchSizing={touchSizing}
        language={language}
        onToggleSort={toggleSortMode}
      />
      {dropdownItems}
      {modePopover && modeMenuAction && (
        <div
          className="-mx-2 mt-1 shrink-0 border-t px-2 pt-1"
          data-web-shell-mode-menu-footer=""
        >
          <Button
            type="button"
            variant="ghost"
            disabled={modeMenuAction.disabled}
            data-web-shell-permission-rules-item=""
            className="w-full justify-between gap-2 px-2 text-xs font-normal text-foreground pointer-coarse:min-h-11"
            onClick={() => {
              if (modeMenuAction.disabled) return;
              handoffRef.current = true;
              onOpenChange(false);
              modeMenuAction.onSelect();
            }}
          >
            <span className="inline-flex min-w-0 items-center gap-2">
              <SlidersHorizontalIcon
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <span className="truncate">{modeMenuAction.label}</span>
            </span>
            {modeMenuAction.count !== undefined && modeMenuAction.count > 0 && (
              <span
                className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground"
                data-web-shell-permission-rules-count=""
              >
                {modeMenuAction.count}
              </span>
            )}
          </Button>
        </div>
      )}
      {pickerContext && manageModels && (
        <div className="-mx-2 mt-1 shrink-0 border-t px-2 pt-1">
          <Button
            type="button"
            variant="ghost"
            className="w-full justify-start gap-2 px-2 text-xs font-normal text-muted-foreground pointer-coarse:min-h-11"
            onClick={() => {
              handoffRef.current = true;
              hoverCard.dismissHoverCard();
              onOpenChange(false);
              manageModels(pickerContext);
            }}
          >
            <SettingsIcon className="size-3.5" aria-hidden="true" />
            {t('model.manage')}
          </Button>
        </div>
      )}
    </>
  );

  if (mobileSheet) {
    return (
      <Drawer
        open={open}
        onOpenChange={(nextOpen) => {
          if (nextOpen) selectionRef.current = handoffRef.current = false;
          onOpenChange(nextOpen);
        }}
        shouldScaleBackground={false}
      >
        <DrawerTrigger ref={triggerRef} asChild>
          {trigger}
        </DrawerTrigger>
        <DrawerContent
          aria-describedby={undefined}
          data-web-shell-model-sheet={modePopover ? undefined : ''}
          data-web-shell-mode-sheet={modePopover ? '' : undefined}
          // Override vaul's runtime-injected unlayered `[data-vaul-drawer]{touch-action:none}`
          // so native vertical touch scrolling works inside the sheet on iOS/Android.
          style={{ touchAction: 'pan-y' }}
          className="max-h-[min(85dvh,calc(100dvh-var(--web-shell-visual-viewport-inset-bottom,0px)-16px))]! pb-[max(1rem,env(safe-area-inset-bottom))]"
          onClick={(event) => event.stopPropagation()}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (handoffRef.current) {
              handoffRef.current = false;
              return;
            }
            if (modePopover && selectionRef.current && onSelectCloseAutoFocus) {
              selectionRef.current = false;
              onSelectCloseAutoFocus();
              return;
            }
            selectionRef.current = false;
            triggerRef.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (isChannelAliasInput(event) || isHostOverlayEvent(event)) {
              event.preventDefault();
            }
          }}
          onPointerDownOutside={(event) => {
            if (isHostOverlayEvent(event.detail.originalEvent)) {
              event.preventDefault();
            }
          }}
          onInteractOutside={(event) => {
            if (isHostOverlayEvent(event.detail.originalEvent)) {
              event.preventDefault();
            }
          }}
        >
          <DrawerTitle className="sr-only">
            {modePopover ? t('status.mode') : t('model.select')}
          </DrawerTitle>
          <div
            ref={sheetBodyRef}
            tabIndex={-1}
            className={`flex min-h-0 flex-col overflow-clip px-3 outline-none ${modePopover ? '' : 'pt-2'}`}
            data-web-shell-model-sheet-list={modePopover ? undefined : ''}
            data-vaul-no-drag
          >
            {list}
          </div>
          <div
            ref={sheetFooterRef}
            tabIndex={-1}
            className="shrink-0 outline-none"
            data-web-shell-model-sheet-footer={modePopover ? undefined : ''}
          >
            {reasoningControls && (
              <div className={styles.sheetSectionRow} data-vaul-no-drag>
                {reasoningControls}
              </div>
            )}
            <div className="px-3 pt-2">
              <Button
                className="w-full"
                data-web-shell-model-sheet-done={modePopover ? undefined : ''}
                data-web-shell-mode-sheet-done={modePopover ? '' : undefined}
                onClick={() => onOpenChange(false)}
              >
                {t('common.done')}
              </Button>
            </div>
          </div>
        </DrawerContent>
      </Drawer>
    );
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      {tooltip ? (
        <ToolbarPopoverTooltip open={open} content={tooltip}>
          <PopoverTrigger ref={triggerRef} asChild>
            {trigger}
          </PopoverTrigger>
        </ToolbarPopoverTooltip>
      ) : (
        <PopoverTrigger ref={triggerRef} asChild>
          {trigger}
        </PopoverTrigger>
      )}
      <PopoverContent
        ref={setPopoverElement}
        side="top"
        align="start"
        collisionPadding={8}
        collisionBoundary={collisionBoundary ?? undefined}
        data-web-shell-toolbar-popover
        data-web-shell-compact-overlay={compact ? '' : undefined}
        data-web-shell-model-picker={pickerContext ? '' : undefined}
        aria-label={pickerContext ? t('model.select') : undefined}
        data-web-shell-mode-popover={modePopover ? '' : undefined}
        onClick={(event) => event.stopPropagation()}
        onPointerMove={hoverCard.popoverPointerProps.onPointerMove}
        onPointerEnter={() => {
          hover?.content.onPointerEnter?.();
          hoverCard.popoverPointerProps.onPointerEnter?.();
        }}
        onPointerLeave={() => {
          hover?.content.onPointerLeave?.();
          hoverCard.popoverPointerProps.onPointerLeave?.();
        }}
        onPointerDownCapture={hover?.content.onPointerDownCapture}
        onFocusCapture={hover?.content.onFocusCapture}
        onEscapeKeyDown={(event) => {
          if (isChannelAliasInput(event)) {
            event.preventDefault();
            return;
          }
          if (isHostOverlayEvent(event) || hoverCard.handleEscapeKeyDown()) {
            event.preventDefault();
          } else {
            escapeRef.current = true;
          }
        }}
        onOpenAutoFocus={(event) => {
          if (!pickerContext) return;
          event.preventDefault();
          if (!hover?.active)
            (searchInputRef.current ?? (event.target as HTMLElement)).focus();
        }}
        onPointerDownOutside={(event) => {
          if (isHostOverlayEvent(event.detail.originalEvent)) {
            event.preventDefault();
            return;
          }
          const target = event.target;
          if (!(target instanceof Element)) return;
          if (target.closest('[data-web-shell-toolbar-popover-trigger]')) {
            handoffRef.current = true;
          }
          if (
            target.closest(
              '[data-web-shell-unavailable-model-tooltip], [data-web-shell-model-hover-card]',
            )
          ) {
            event.preventDefault();
          }
        }}
        onInteractOutside={(event) => {
          if (isHostOverlayEvent(event.detail.originalEvent)) {
            event.preventDefault();
            return;
          }
          const target = event.target;
          if (
            target instanceof Element &&
            target.closest(
              '[data-web-shell-unavailable-model-tooltip], [data-web-shell-model-hover-card]',
            )
          ) {
            event.preventDefault();
          }
        }}
        onCloseAutoFocus={(event) => {
          if (hover?.passiveClose(event)) return;
          if (handoffRef.current) {
            event.preventDefault();
            handoffRef.current = false;
            escapeRef.current = false;
            return;
          }
          if (
            document.activeElement instanceof HTMLElement &&
            document.activeElement.closest('[data-web-shell-toolbar-popover]')
          ) {
            event.preventDefault();
            selectionRef.current = false;
            if (escapeRef.current) triggerRef.current?.focus();
            escapeRef.current = false;
            return;
          }
          if (!selectionRef.current) {
            escapeRef.current = false;
            return;
          }
          event.preventDefault();
          selectionRef.current = false;
          if (
            !(document.activeElement instanceof HTMLElement) ||
            document.activeElement === document.body ||
            document.activeElement === document.documentElement
          ) {
            triggerRef.current?.focus();
          }
          escapeRef.current = false;
        }}
      >
        {list}
        {hoverCard.hoverCard}
      </PopoverContent>
    </Popover>
  );
}
