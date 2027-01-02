/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useId,
  useMemo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { ChevronDown } from 'lucide-react';
import type { ReasoningSelection } from '@qwen-code/sdk/daemon';
import type { DaemonReasoningControls } from '@qwen-code/web-shell/daemon-react-sdk';
import type { PermissionRequest } from '../../adapters/types';
import type { PlanApprovalSelection } from '../../chat-core/contract';
import { useIsLargeScreen } from '../../hooks/useIsLargeScreen';
import { MODEL_SHEET_QUERY } from '../../hooks/useIsTouchComposer';
import { useI18n } from '../../i18n';
import { useTheme } from '../../themeContext';
import type { ComposerModelHint } from '../../utils/composerModels';
import type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipMount,
} from '../../unavailableModels';
import {
  ApprovalModeContent,
  getApprovalModeItems,
  getModeLabel,
} from '../ChatEditor-approval-mode';
import {
  ComposerReasoningControls,
  getReasoningStatusLabel,
} from '../ComposerReasoningControls';
import { ModelTriggerButton } from '../ModelHealthBadge';
import { ModelIcon } from '../ToolbarDropdownRow';
import { ToolbarPopover } from '../ToolbarPopover';
import { useModelShortcuts } from '../model-shortcuts';
import { useComposerHover } from '../use-composer-hover';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import composerStyles from '../ChatEditor.module.css';
import styles from './PlanApprovalFooter.module.css';

export interface PlanApprovalConfig {
  readonly planExecutionMode: string;
  readonly autoDiagnostics?: React.ReactNode;
  readonly availableModes: readonly string[];
  readonly currentModel: string;
  readonly availableModels: readonly ComposerModelHint[];
  readonly unavailableModels?: readonly WebShellUnavailableModel[];
  readonly currentReasoning?: DaemonReasoningControls;
  readonly compactOverlays?: boolean;
  readonly modelShortcutsKey?: string;
  readonly modelRoutes?: ReadonlyMap<string, string>;
  readonly mountUnavailableModelTooltip?: WebShellUnavailableModelTooltipMount;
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
  const { t, language } = useI18n();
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
  const [targetMenuOpen, setTargetMenuOpen] = useState(false);
  const pickerContext = {
    composerId: useId(),
    sessionId: request.sessionId,
    currentModelId: selectedModelId || undefined,
    language,
    theme: useTheme(),
  };
  const mobileSheet = useIsLargeScreen(MODEL_SHEET_QUERY);
  const { modelDropdownOpen, setModelDropdownOpen, closePickers, hover } =
    useComposerHover(
      executeDisabled || mobileSheet || modeMenuOpen || targetMenuOpen,
      pickerContext,
    );

  useEffect(() => {
    setSelectedMode(config.planExecutionMode);
    setSelectedTarget(hereOption.id);
    setSelectedModelId(config.currentModel);
    setSelectedEffort(initialEffort);
    setModeMenuOpen(false);
    closePickers();
    setTargetMenuOpen(false);
  }, [
    request.id,
    config.planExecutionMode,
    config.currentModel,
    hereOption.id,
    initialEffort,
    closePickers,
  ]);

  const modeItems = useMemo(
    () =>
      getApprovalModeItems(
        [...config.availableModes, config.planExecutionMode],
        t,
      ),
    [config.availableModes, config.planExecutionMode, t],
  );

  const availableModels = useMemo(() => {
    if (
      !config.currentModel ||
      config.availableModels.some((item) => item.id === config.currentModel)
    ) {
      return config.availableModels;
    }
    return [
      {
        id: config.currentModel,
        label: config.currentModel,
        reasoningPreview: config.currentReasoning,
      },
      ...config.availableModels,
    ];
  }, [config.availableModels, config.currentModel, config.currentReasoning]);
  const modelOptions = useModelShortcuts(
    config.modelShortcutsKey,
    availableModels,
    config.unavailableModels,
    config.modelRoutes,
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

  const hasModelOverride =
    selectedModelId !== config.currentModel || selectedEffort !== initialEffort;
  const isSubSession = selectedTarget === subOption.id;
  const modelLabel =
    selectedModel?.label || selectedModelId || t('model.select');
  const modelChipLabel = effectiveReasoning
    ? `${modelLabel} · ${getReasoningStatusLabel(effectiveReasoning, t)}`
    : modelLabel;

  const stageModel = (modelId: string, effort?: ReasoningSelection) => {
    const model = modelOptions.find((item) => item.id === modelId);
    if (executeDisabled || !model || model.disabled) return;

    const reasoning =
      modelId === config.currentModel
        ? (config.currentReasoning ?? model.reasoningPreview)
        : model.reasoningPreview;
    const nextEffort =
      effort ??
      (modelId === selectedModelId
        ? selectedEffort
        : deriveEffortSelection(reasoning));
    setSelectedModelId(modelId);
    setSelectedEffort(nextEffort);
    if (modelId !== config.currentModel || nextEffort !== initialEffort) {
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

  const modeLabel = getModeLabel(selectedMode, t);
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
        <div
          className={styles.footerConfig}
          data-plan-approval-config
          onKeyDown={(event) => event.stopPropagation()}
        >
          <ToolbarPopover
            compact={config.compactOverlays}
            modePopover
            autoDiagnostics={config.autoDiagnostics}
            open={modeMenuOpen && !executeDisabled}
            items={modeItems}
            activeId={selectedMode}
            tooltip={modeLabel}
            onOpenChange={(open) => {
              setModeMenuOpen(open);
              if (open) closePickers();
            }}
            onSelect={(mode) => {
              setSelectedMode(mode);
              setModeMenuOpen(false);
            }}
            trigger={
              <button
                type="button"
                className={`${composerStyles.toolBtn} ${composerStyles.modeToolBtn} ${styles.configTrigger} ${selectedMode === 'yolo' ? composerStyles.modeToolBtnDanger : ''}`}
                disabled={executeDisabled}
                aria-label={t('approval.plan.chooseMode')}
                aria-description={modeLabel}
                data-web-shell-toolbar-popover-trigger
                data-plan-mode-trigger
              >
                <ApprovalModeContent mode={selectedMode} label={modeLabel} />
              </button>
            }
          />

          <ToolbarPopover
            compact={config.compactOverlays}
            hover={hover.model}
            open={modelDropdownOpen && !executeDisabled}
            items={modelOptions}
            activeId={selectedModelId}
            tooltip={modelChipLabel}
            pickerContext={pickerContext}
            itemTooltipMount={config.mountUnavailableModelTooltip}
            currentReasoning={effectiveReasoning}
            reasoningControls={
              effectiveReasoning ? (
                <ComposerReasoningControls
                  reasoning={effectiveReasoning}
                  busy={executeDisabled}
                  onSelect={(value) => stageModel(selectedModelId, value)}
                />
              ) : (
                <div className={composerStyles.reasoningThinkingRow}>
                  <span>{t('reasoning.effort')}</span>
                  <span>{t('approval.plan.noReasoning')}</span>
                </div>
              )
            }
            effortBusy={executeDisabled}
            onOpenChange={(open) => {
              setModelDropdownOpen(open);
              if (open) setModeMenuOpen(false);
            }}
            onSelect={(modelId, source) => {
              stageModel(modelId);
              if (source !== 'sheet') closePickers();
            }}
            onSelectEffort={(modelId, value) => {
              stageModel(modelId, value);
              closePickers();
            }}
            trigger={
              <ModelTriggerButton
                {...hover.model.trigger}
                type="button"
                className={`${composerStyles.toolBtn} ${composerStyles.modelToolBtn} ${styles.configTrigger}`}
                disabled={executeDisabled}
                ariaLabel={t('approval.plan.chooseModel')}
                aria-description={modelChipLabel}
                chipLabel={modelChipLabel}
                displayText={modelChipLabel}
                showModelLabel
                icon={<ModelIcon />}
                health={undefined}
                language={language}
                data-plan-model-trigger
                onClick={hover.model.pinOnClick}
              />
            }
          />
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
