/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { useConnection } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  resolveWebShellBackendCapabilities,
  useWebShellCustomization,
} from '../../customization';
import { SESSION_SHELL_COMMAND_FEATURE } from '../../constants/sessions';
import { useApprovalModes } from '../../hooks/useApprovalModes';
import {
  clearComposerDraftIfMatches,
  type EditorHandle,
} from '../../hooks/useComposerCore';
import {
  getComposerDraftStorageKey,
  loadComposerDraft,
} from '../../hooks/composer-draft-storage';
import { useI18n } from '../../i18n';
import {
  isModelSetupCommand,
  resolveModelManagement,
} from '../../modelManagement';
import { isVisibleComposerModel } from '../../utils/composerModels';
import { nextApprovalMode } from '../../utils/planMode';
import { ChatEditor } from '../ChatEditor';
import { DAEMON_COMPOSER_INTEGRATIONS } from '../composer/daemon-composer-integrations';
import type { SideTaskPanelProps } from './SideTaskPanel';
import type { SideTaskDraftState } from './side-task-first-submit';

export type { SideTaskDraftState } from './side-task-first-submit';

export function SideTaskDraft({
  draft,
  tabId,
  parentSessionId,
  title,
  workspaceCwd,
  createSession,
  onCreated,
  onError,
  onImageIngestionNotice,
  modelManagement,
  unavailableModels,
  mountUnavailableModelTooltip,
  sessionWorkflowEnabled,
}: SideTaskPanelProps & { draft: SideTaskDraftState }) {
  const { t } = useI18n();
  const parent = useConnection();
  const { allowedApprovalModes, backendCapabilities } =
    useWebShellCustomization();
  const caps = resolveWebShellBackendCapabilities(backendCapabilities);
  const modes = useApprovalModes(workspaceCwd, allowedApprovalModes);
  const editor = useRef<EditorHandle>(null);
  const [busy, setBusy] = useState(Boolean(draft.creating));
  const [failed, setFailed] = useState(false);
  const [choices, setChoices] = useState(draft.choices ?? {});
  const choose = (patch: typeof choices) => {
    if (draft.creating) return;
    draft.choices = { ...choices, ...patch };
    setChoices(draft.choices);
  };
  const plan = choices.plan ?? parent.currentMode === 'plan';
  const mode =
    choices.mode ??
    (parent.currentMode === 'plan'
      ? parent.planExecutionMode
      : parent.currentMode) ??
    'default';
  const models = (parent.models ?? []).filter(isVisibleComposerModel);
  const reasoning = choices.model
    ? models.find((model) => model.id === choices.model)?.reasoningPreview
    : parent.reasoning;
  const allowAdd = resolveModelManagement(modelManagement).allowAdd;
  useEffect(() => {
    const key = getComposerDraftStorageKey(undefined, tabId);
    draft.discard = () => {
      editor.current?.clearText();
      editor.current?.clearAttachments?.();
      clearComposerDraftIfMatches(key, loadComposerDraft(key) ?? '');
    };
    draft.focus = () => requestAnimationFrame(() => editor.current?.focus());
    draft.focus();
    return () => {
      draft.focus = undefined;
    };
  }, [draft, tabId, failed]);
  useEffect(() => {
    if (!busy || !draft.creating) return;
    let active = true;
    void draft.creating.then((result) => {
      if (!active || !result) return;
      const { error } = result;
      draft.creating = undefined;
      setBusy(false);
      setFailed(true);
      onError?.(error, t('sideTask.createFailed'));
    });
    return () => {
      active = false;
    };
  }, [busy, draft, onError, t]);
  return (
    <div
      className="flex h-full min-w-0 flex-col gap-3 overflow-auto p-3"
      data-testid="side-task-draft"
    >
      <div className="my-auto text-sm text-muted-foreground">
        <p className="mb-1 break-all font-medium text-foreground">
          {parent.displayName?.trim() || parentSessionId.slice(0, 8)}
        </p>
        <p>{t('sideTask.draftHint')}</p>
        <p className="mt-1 break-all text-xs">{workspaceCwd}</p>
      </div>
      {failed && (
        <span role="alert" className="text-sm text-destructive">
          {t('sideTask.createFailed')}
        </span>
      )}
      {busy && <span role="status">{t('sideTask.creating')}</span>}
      <ChatEditor
        ref={editor}
        draftScopeKey={tabId}
        modelControlsDisabled={busy}
        workflowModePending={busy}
        atWorkspaceCwd={workspaceCwd}
        workspaceFeaturesEnabled
        shellModeEnabled={parent.capabilities?.features.includes(
          SESSION_SHELL_COMMAND_FEATURE,
        )}
        oneShotShellMode
        commands={(parent.commands ?? []).filter(
          (command) =>
            allowAdd ||
            !isModelSetupCommand(`/${command.name}`, parent.commands),
        )}
        skills={parent.skills?.map((name) => ({
          name,
          description:
            parent.commands?.find((command) => command.name === name)
              ?.description ?? '',
        }))}
        composerIntegrations={DAEMON_COMPOSER_INTEGRATIONS}
        draftImagePreviewInComposer
        onImageIngestionNotice={onImageIngestionNotice}
        placeholderText={t('splitView.composerPlaceholder')}
        disabled={busy}
        submitDisabled={busy}
        visibleToolbarActions={[
          'addMenu',
          'approvalMode',
          'plan',
          'workflowMode',
          'model',
        ]}
        currentModel={choices.model ?? parent.currentModel}
        availableModels={models}
        unavailableModels={unavailableModels}
        mountUnavailableModelTooltip={mountUnavailableModelTooltip}
        onSelectModel={(model) => choose({ model, effort: undefined })}
        reasoning={
          reasoning && choices.effort
            ? {
                ...reasoning,
                effort: choices.effort,
                enabled: choices.effort !== 'none',
              }
            : reasoning
        }
        onSelectReasoningEffort={(effort) => choose({ effort })}
        currentMode={mode}
        availableModes={modes}
        modeControlsDisabled={!caps.approval || busy}
        onSelectMode={(mode) => choose({ mode })}
        onCycleMode={() => {
          const next = nextApprovalMode(modes, mode);
          if (next) choose({ mode: next });
        }}
        planMode={plan}
        onTogglePlan={caps.plan ? () => choose({ plan: !plan }) : undefined}
        sessionWorkflowEnabled={sessionWorkflowEnabled}
        workflowMode={
          parent.workflowMode && choices.workflow !== undefined
            ? { ...parent.workflowMode, requested: choices.workflow }
            : parent.workflowMode
        }
        workflowModeStatus={parent.workflowModeStatus}
        onWorkflowModeChange={(workflow) => choose({ workflow })}
        onSubmit={(text, images, files, commit, metadata) => {
          if (
            draft.creating ||
            parent.sessionId !== parentSessionId ||
            (!text.trim() && !images?.length && !files?.length)
          )
            return false;
          if (!allowAdd && isModelSetupCommand(text, parent.commands)) {
            onImageIngestionNotice?.(
              'warning',
              t('settings.models.addDisabled'),
            );
            return false;
          }
          setFailed(false);
          setBusy(true);
          draft.creating = createSession(tabId, parentSessionId, title).then(
            ({ sessionId }) => {
              draft.pending = {
                sessionId,
                text,
                images,
                files,
                metadata: {
                  inputAnnotations: metadata?.inputAnnotations,
                  shellMode: metadata?.shellMode,
                },
                choices,
              };
              draft.creating = undefined;
              onCreated(tabId, sessionId);
              commit?.();
            },
            (error: unknown) => ({ error }),
          );
          return false;
        }}
      />
    </div>
  );
}
