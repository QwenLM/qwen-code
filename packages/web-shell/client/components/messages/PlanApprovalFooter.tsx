/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { ChevronDown } from 'lucide-react';
import type { ReasoningSelection } from '@qwen-code/sdk/daemon';
import type { DaemonReasoningControls } from '@qwen-code/web-shell/daemon-react-sdk';
import type { PermissionRequest } from '../../adapters/types';
import type { PlanApprovalSelection } from '../../chat-core/contract';
import { useI18n } from '../../i18n';
import {
  appendUnavailableComposerModels,
  type ComposerModelHint,
  type ComposerModelOption,
} from '../../utils/composerModels';
import type { WebShellUnavailableModel } from '../../unavailableModels';
import { ModeIcon } from '../ModeIcon';
import { ModelIcon } from '../ToolbarDropdownRow';
import {
  getReasoningRowLabel,
  getReasoningStops,
} from '../ComposerReasoningControls';
import { filterToolbarDropdownItems } from '../toolbarDropdown';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import styles from './PlanApprovalFooter.module.css';

export interface PlanApprovalConfig {
  readonly planExecutionMode: string;
  readonly availableModes: readonly string[];
  readonly currentModel: string;
  readonly availableModels: readonly ComposerModelHint[];
  readonly unavailableModels?: readonly WebShellUnavailableModel[];
  readonly currentReasoning?: DaemonReasoningControls;
}

export interface PlanApprovalFooterProps {
  request: PermissionRequest;
  config: PlanApprovalConfig;
  rejectOption?: PermissionRequest['options'][number];
  hereOption: PermissionRequest['options'][number];
  subOption: PermissionRequest['options'][number];
  disabled: boolean;
  onlyCancel?: boolean;
  rejectButtonRef?: (el: HTMLButtonElement | null) => void;
  primaryButtonRef?: (el: HTMLButtonElement | null) => void;
  rejectTabIndex?: number;
  primaryTabIndex?: number;
  onConfirm: (optionId: string, selection?: PlanApprovalSelection) => void;
  onFocusOption?: (optionId: string) => void;
}

function deriveEffortSelection(
  reasoning?: DaemonReasoningControls,
): ReasoningSelection | undefined {
  if (!reasoning) return undefined;
  if (!reasoning.enabled) return 'none';
  if (reasoning.efforts.length === 0 || reasoning.enableValue === 'default') {
    return 'default';
  }
  return reasoning.effort;
}

function formatEffortLabel(
  effort: ReasoningSelection | undefined,
  reasoning: DaemonReasoningControls | undefined,
  t: ReturnType<typeof useI18n>['t'],
): string | undefined {
  if (!reasoning) return undefined;
  if (effort === 'none') return t('reasoning.effort.none');
  if (effort === 'default') return t('reasoning.effort.default');
  if (effort) return t(`reasoning.effort.${effort}`);
  return getReasoningRowLabel(reasoning, t);
}

function stopEscapeToCard(event: ReactKeyboardEvent) {
  if (event.key === 'Escape') {
    event.stopPropagation();
  }
}

export function PlanApprovalFooter({
  request,
  config,
  rejectOption,
  hereOption,
  subOption,
  disabled,
  onlyCancel = false,
  rejectButtonRef,
  primaryButtonRef,
  rejectTabIndex = 0,
  primaryTabIndex = 0,
  onConfirm,
  onFocusOption,
}: PlanApprovalFooterProps) {
  const { t } = useI18n();
  const executeDisabled = disabled || onlyCancel;
  const initialEffort = useMemo(
    () => deriveEffortSelection(config.currentReasoning),
    [config.currentReasoning],
  );

  const [selectedMode, setSelectedMode] = useState(config.planExecutionMode);
  const [selectedTarget, setSelectedTarget] = useState<string>(hereOption.id);
  const [selectedModelId, setSelectedModelId] = useState(config.currentModel);
  const [selectedEffort, setSelectedEffort] = useState<
    ReasoningSelection | undefined
  >(initialEffort);
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [targetMenuOpen, setTargetMenuOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  useEffect(() => {
    setSelectedMode(config.planExecutionMode);
    setSelectedTarget(hereOption.id);
    setSelectedModelId(config.currentModel);
    setSelectedEffort(initialEffort);
    setModeMenuOpen(false);
    setModelPopoverOpen(false);
    setTargetMenuOpen(false);
    setSearchQuery('');
  }, [
    request.id,
    config.planExecutionMode,
    config.currentModel,
    hereOption.id,
    initialEffort,
  ]);

  const modeChoices = useMemo(() => {
    const filtered = config.availableModes.filter((mode) => mode !== 'plan');
    if (filtered.length === 0) return [config.planExecutionMode];
    return filtered.includes(config.planExecutionMode)
      ? filtered
      : [config.planExecutionMode, ...filtered];
  }, [config.availableModes, config.planExecutionMode]);

  const modelOptions = useMemo<ComposerModelOption[]>(() => {
    const merged = appendUnavailableComposerModels(
      config.availableModels,
      config.unavailableModels,
    );
    if (
      config.currentModel &&
      !merged.some((item) => item.id === config.currentModel)
    ) {
      merged.unshift({
        id: config.currentModel,
        label: config.currentModel,
        reasoningPreview: config.currentReasoning,
      });
    }
    return merged;
  }, [
    config.availableModels,
    config.unavailableModels,
    config.currentModel,
    config.currentReasoning,
  ]);

  const searchableModels = useMemo(
    () =>
      modelOptions.map((item) => ({
        ...item,
        label: item.label || item.id,
        searchText: [item.id, item.description ?? ''].join(' '),
      })),
    [modelOptions],
  );

  const visibleModels = useMemo(
    () =>
      filterToolbarDropdownItems(
        searchableModels,
        searchableModels.length > 8 ? searchQuery : '',
      ),
    [searchableModels, searchQuery],
  );

  const selectedModel = useMemo(
    () => modelOptions.find((item) => item.id === selectedModelId),
    [modelOptions, selectedModelId],
  );

  const selectedReasoning = useMemo<DaemonReasoningControls | undefined>(() => {
    if (selectedModelId === config.currentModel && config.currentReasoning) {
      return config.currentReasoning;
    }
    return selectedModel?.reasoningPreview;
  }, [
    selectedModelId,
    config.currentModel,
    config.currentReasoning,
    selectedModel,
  ]);

  const effectiveReasoning = useMemo<
    DaemonReasoningControls | undefined
  >(() => {
    if (!selectedReasoning) return undefined;
    if (selectedEffort === undefined) return selectedReasoning;
    if (selectedEffort === 'none') {
      return { ...selectedReasoning, enabled: false };
    }
    if (selectedEffort === 'default') {
      return { ...selectedReasoning, enabled: true, effort: 'default' };
    }
    return { ...selectedReasoning, enabled: true, effort: selectedEffort };
  }, [selectedReasoning, selectedEffort]);

  const effortStops = useMemo(
    () => (effectiveReasoning ? getReasoningStops(effectiveReasoning) : []),
    [effectiveReasoning],
  );

  const hasModelOverride =
    selectedModelId !== config.currentModel || selectedEffort !== initialEffort;
  const isSubSession = selectedTarget === subOption.id;
  const modelDisplayName =
    selectedModel?.label || selectedModelId || t('model.select');
  const effortText = formatEffortLabel(selectedEffort, selectedReasoning, t);

  const handleSelectModel = (model: ComposerModelOption) => {
    if (model.disabled) return;
    const nextReasoning =
      model.id === config.currentModel && config.currentReasoning
        ? config.currentReasoning
        : model.reasoningPreview;
    const nextEffort = deriveEffortSelection(nextReasoning);
    setSelectedModelId(model.id);
    setSelectedEffort(nextEffort);
    const overridden =
      model.id !== config.currentModel || nextEffort !== initialEffort;
    if (overridden) {
      setSelectedTarget(subOption.id);
    }
  };

  const handleSelectEffort = (value: ReasoningSelection) => {
    setSelectedEffort(value);
    const overridden =
      selectedModelId !== config.currentModel || value !== initialEffort;
    if (overridden) {
      setSelectedTarget(subOption.id);
    }
  };

  const handleResetModel = () => {
    setSelectedModelId(config.currentModel);
    setSelectedEffort(initialEffort);
  };

  const handleSelectDestination = (optionId: string) => {
    setSelectedTarget(optionId);
    setTargetMenuOpen(false);
    // Keep the displayed model honest when returning to the current session.
    if (optionId === hereOption.id && hasModelOverride) {
      setSelectedModelId(config.currentModel);
      setSelectedEffort(initialEffort);
    }
  };

  const handleExecute = () => {
    const modeOverride =
      selectedMode !== config.planExecutionMode ? selectedMode : undefined;
    const sendSubOverrides = isSubSession && hasModelOverride;
    const modelForPayload = sendSubOverrides ? selectedModelId : undefined;
    const effortForPayload =
      sendSubOverrides && modelForPayload && selectedEffort !== undefined
        ? selectedEffort
        : undefined;
    const selection: PlanApprovalSelection | undefined =
      modeOverride !== undefined ||
      modelForPayload !== undefined ||
      effortForPayload !== undefined
        ? {
            ...(modeOverride !== undefined
              ? { planExecutionMode: modeOverride }
              : {}),
            ...(modelForPayload !== undefined
              ? { subSessionModel: modelForPayload }
              : {}),
            ...(effortForPayload !== undefined
              ? { subSessionReasoningEffort: effortForPayload }
              : {}),
          }
        : undefined;
    onConfirm(selectedTarget, selection);
  };

  const modeLabel = t(`mode.label.${selectedMode}`);
  const execButtonLabel = isSubSession
    ? t('approval.option.executeInSubSessionShort')
    : t('approval.option.executeHereShort');

  return (
    <div className={styles.wrapper} data-plan-approval-footer>
      {hasModelOverride && isSubSession && (
        <div className={styles.notice} role="status">
          <span>{t('approval.plan.switchedToSubSession')}</span>
          <button
            type="button"
            className={styles.resetButton}
            disabled={executeDisabled}
            data-approval-shortcuts-ignore
            onClick={handleResetModel}
          >
            {t('approval.plan.resetModel')}
          </button>
        </div>
      )}

      <div className={styles.footer} data-plan-approval-bar>
        <div className={styles.footerConfig} data-plan-approval-config>
          <DropdownMenu
            open={modeMenuOpen}
            onOpenChange={setModeMenuOpen}
            modal={false}
          >
            <DropdownMenuTrigger
              type="button"
              className={`${styles.configTrigger} ${styles.modeTrigger}`}
              disabled={executeDisabled}
              aria-label={t('approval.plan.chooseMode')}
              data-approval-shortcuts-ignore
              data-plan-mode-trigger
            >
              <span className={styles.triggerMain}>
                <span className={styles.triggerIcon} aria-hidden="true">
                  <ModeIcon mode={selectedMode} />
                </span>
                <span>{modeLabel}</span>
              </span>
              <ChevronDown
                size={13}
                className={styles.triggerChevron}
                aria-hidden="true"
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              side="top"
              className={styles.menuContent}
              data-approval-shortcuts-ignore
              onKeyDown={stopEscapeToCard}
            >
              <div className={styles.menuHeader}>
                {t('approval.plan.chooseMode')}
              </div>
              {modeChoices.map((mode) => {
                const active = mode === selectedMode;
                return (
                  <DropdownMenuItem
                    key={mode}
                    className={`${styles.menuItem}${active ? ` ${styles.menuItemActive}` : ''}`}
                    data-plan-mode-option={mode}
                    onSelect={() => {
                      setSelectedMode(mode);
                      setModeMenuOpen(false);
                    }}
                  >
                    <span className={styles.menuItemTop}>
                      <span>{t(`mode.label.${mode}`)}</span>
                      {active && (
                        <span
                          className={styles.menuItemCheck}
                          aria-hidden="true"
                        >
                          ✓
                        </span>
                      )}
                    </span>
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>

          <Popover
            open={modelPopoverOpen}
            onOpenChange={(open) => {
              setModelPopoverOpen(open);
              if (!open) setSearchQuery('');
            }}
          >
            <PopoverTrigger asChild>
              <button
                type="button"
                className={`${styles.configTrigger} ${styles.modelTrigger}${
                  hasModelOverride ? ` ${styles.configTriggerOverridden}` : ''
                }`}
                disabled={executeDisabled}
                aria-label={t('approval.plan.chooseModel')}
                data-approval-shortcuts-ignore
                data-plan-model-trigger
              >
                <span className={styles.triggerMain}>
                  <span className={styles.triggerIcon} aria-hidden="true">
                    <ModelIcon />
                  </span>
                  <span className={styles.modelName}>{modelDisplayName}</span>
                  {effortText && (
                    <>
                      <span
                        className={styles.effortSeparator}
                        aria-hidden="true"
                      >
                        ·
                      </span>
                      <span
                        className={`${styles.effortLabel}${
                          hasModelOverride
                            ? ` ${styles.effortLabelOverridden}`
                            : ''
                        }`}
                      >
                        {effortText}
                      </span>
                    </>
                  )}
                </span>
                <ChevronDown
                  size={13}
                  className={styles.triggerChevron}
                  aria-hidden="true"
                />
              </button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              side="top"
              className={styles.popoverContent}
              data-approval-shortcuts-ignore
              onKeyDown={stopEscapeToCard}
            >
              <div className={styles.popoverHeader}>
                <span className={styles.popoverTitle}>
                  {t('approval.plan.chooseModel')}
                </span>
                {hasModelOverride && (
                  <button
                    type="button"
                    className={styles.resetButton}
                    disabled={executeDisabled}
                    onClick={handleResetModel}
                  >
                    {t('approval.plan.resetModel')}
                  </button>
                )}
              </div>

              {modelOptions.length > 8 && (
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder={t('model.search')}
                  aria-label={t('model.search')}
                  className={styles.searchInput}
                />
              )}

              <div className={styles.modelList} role="listbox">
                {visibleModels.length === 0 ? (
                  <div className={styles.emptyState}>
                    {searchQuery
                      ? t('model.noMatch', { query: searchQuery })
                      : t('model.none')}
                  </div>
                ) : (
                  visibleModels.map((model) => {
                    const active = model.id === selectedModelId;
                    const rowEffort =
                      model.id === config.currentModel &&
                      config.currentReasoning
                        ? formatEffortLabel(
                            selectedModelId === config.currentModel
                              ? selectedEffort
                              : initialEffort,
                            config.currentReasoning,
                            t,
                          )
                        : model.reasoningPreview
                          ? getReasoningRowLabel(model.reasoningPreview, t)
                          : undefined;
                    return (
                      <button
                        key={model.id}
                        type="button"
                        role="option"
                        aria-selected={active}
                        disabled={model.disabled}
                        data-plan-model-option={model.id}
                        className={`${styles.modelRow}${active ? ` ${styles.modelRowActive}` : ''}`}
                        onClick={() => handleSelectModel(model)}
                      >
                        <span className={styles.modelRowTop}>
                          <span className={styles.modelRowName}>
                            {model.label}
                          </span>
                          {rowEffort && (
                            <span className={styles.modelRowMeta}>
                              {rowEffort}
                            </span>
                          )}
                        </span>
                        {(model.tooltip || model.description) && (
                          <span className={styles.modelRowDesc}>
                            {model.tooltip || model.description}
                          </span>
                        )}
                      </button>
                    );
                  })
                )}
              </div>

              <div className={styles.effortSection} data-plan-effort-section>
                <div className={styles.effortHeader}>
                  <span>{t('reasoning.effort')}</span>
                  {!effectiveReasoning && (
                    <span>{t('approval.plan.noReasoning')}</span>
                  )}
                </div>
                {effectiveReasoning && (
                  <div
                    className={styles.effortRow}
                    role="group"
                    aria-label={t('reasoning.effort')}
                  >
                    {effortStops.map((stop) => (
                      <button
                        key={stop.value}
                        type="button"
                        disabled={!stop.supported}
                        aria-pressed={stop.active}
                        data-plan-effort-option={stop.value}
                        className={`${styles.effortOption}${
                          stop.active ? ` ${styles.effortOptionActive}` : ''
                        }`}
                        onClick={() => handleSelectEffort(stop.value)}
                      >
                        {t(`reasoning.effort.${stop.value}`)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </PopoverContent>
          </Popover>
        </div>

        <div className={styles.footerActions} data-plan-approval-actions>
          {rejectOption && (
            <button
              type="button"
              ref={rejectButtonRef}
              className={styles.rejectBtn}
              disabled={disabled}
              tabIndex={rejectTabIndex}
              data-web-shell-permission-option
              data-option-id={rejectOption.id}
              onClick={() => onConfirm(rejectOption.id)}
              onFocus={() => onFocusOption?.(rejectOption.id)}
            >
              <span data-web-shell-option-label>
                {t('workflow.planReview.continuePlanning')}
              </span>
            </button>
          )}

          <div className={styles.splitExec}>
            <button
              type="button"
              ref={primaryButtonRef}
              className={styles.execPrimary}
              disabled={executeDisabled}
              tabIndex={primaryTabIndex}
              data-web-shell-permission-option
              data-option-id={selectedTarget}
              onClick={handleExecute}
              onFocus={() => onFocusOption?.(hereOption.id)}
            >
              <span data-web-shell-option-label>{execButtonLabel}</span>
            </button>

            <DropdownMenu
              open={targetMenuOpen}
              onOpenChange={setTargetMenuOpen}
              modal={false}
            >
              <DropdownMenuTrigger
                type="button"
                className={styles.execMenuTrigger}
                disabled={executeDisabled}
                aria-label={t('approval.plan.chooseDestination')}
                data-approval-shortcuts-ignore
                data-plan-target-trigger
              >
                <ChevronDown size={14} aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                side="top"
                className={styles.menuContent}
                data-approval-shortcuts-ignore
                onKeyDown={stopEscapeToCard}
              >
                <div className={styles.menuHeader}>
                  {t('approval.plan.chooseDestination')}
                </div>
                {[
                  {
                    option: hereOption,
                    label: t('approval.option.executeHereShort'),
                    desc: t('approval.plan.hereDescription'),
                  },
                  {
                    option: subOption,
                    label: t('approval.option.executeInSubSessionShort'),
                    desc: t('approval.plan.subSessionDescription'),
                  },
                ].map(({ option, label, desc }) => {
                  const active = option.id === selectedTarget;
                  return (
                    <DropdownMenuItem
                      key={option.id}
                      className={`${styles.menuItem}${active ? ` ${styles.menuItemActive}` : ''}`}
                      data-plan-target-option={option.id}
                      onSelect={() => handleSelectDestination(option.id)}
                    >
                      <span className={styles.menuItemTop}>
                        <span>{label}</span>
                        {active && (
                          <span
                            className={styles.menuItemCheck}
                            aria-hidden="true"
                          >
                            ✓
                          </span>
                        )}
                      </span>
                      <span className={styles.menuItemDesc}>{desc}</span>
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </div>
    </div>
  );
}
