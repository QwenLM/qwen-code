/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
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
import { useSubscriptionLogout } from '../../hooks/useSubscriptionLogout';
import { useI18n } from '../../i18n';
import {
  isModelSetupCommand,
  resolveModelManagement,
} from '../../modelManagement';
import {
  availableSessionSkillInfos,
  visibleComposerSkills,
} from '../../utils/appSkills';
import { buildComposerCommands } from '../../utils/composerCommands';
import { isVisibleComposerModel } from '../../utils/composerModels';
import { nextApprovalMode } from '../../utils/planMode';
import { ChatEditor } from '../ChatEditor';
import { DAEMON_COMPOSER_INTEGRATIONS } from '../composer/daemon-composer-integrations';
import { startsWithShellBang } from '../composer/shell-mode-input';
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
  const {
    allowedApprovalModes,
    backendCapabilities,
    hiddenCommands,
    hiddenSlashCommandScope,
  } = useWebShellCustomization();
  const caps = useMemo(
    () => resolveWebShellBackendCapabilities(backendCapabilities),
    [backendCapabilities],
  );
  const { available: subscriptionAvailable } = useSubscriptionLogout({
    t,
    workspaceCwd,
    isBlocked: () => false,
    onBlocked: () => false,
    onNotice: () => {},
    onError: () => {},
  });
  const shellEnabled =
    parent.capabilities?.features.includes(SESSION_SHELL_COMMAND_FEATURE) ===
    true;
  const modes = useApprovalModes(workspaceCwd, allowedApprovalModes);
  const editor = useRef<EditorHandle>(null);
  const [busy, setBusy] = useState(Boolean(draft.creating));
  const [failed, setFailed] = useState(draft.createError !== undefined);
  const reportedErrorRef = useRef<unknown>(undefined);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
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
  const visibleCommands = useMemo(
    () =>
      buildComposerCommands({
        t,
        connectionCommands: parent.commands ?? [],
        localCommandOptions: { subscriptionAvailable },
        visibility: { hiddenCommands, hiddenSlashCommandScope },
        backendCaps: caps,
        backendCompressContext: caps.compressContext,
        allowAdd,
        subscriptionAvailable,
      }),
    [
      t,
      parent.commands,
      subscriptionAvailable,
      hiddenCommands,
      hiddenSlashCommandScope,
      caps,
      allowAdd,
    ],
  );
  const visibleSkills = useMemo(
    () =>
      visibleComposerSkills(
        availableSessionSkillInfos(parent.skills ?? [], visibleCommands),
        { hiddenCommands, hiddenSlashCommandScope },
      ),
    [parent.skills, visibleCommands, hiddenCommands, hiddenSlashCommandScope],
  );
  useEffect(() => {
    const recovered = draft.recovered;
    const instance = editor.current;
    if (!recovered || !instance) return;
    draft.recovered = undefined;
    const shellCommand = recovered.metadata?.shellMode
      ? recovered.text.startsWith('!')
        ? recovered.text.slice(1)
        : recovered.text
      : undefined;
    if (shellCommand !== undefined) {
      instance.editShellCommand(shellCommand, {
        focus: false,
        suppressHistory: true,
      });
    } else {
      instance.setText(recovered.text, { focus: false });
    }
    if (recovered.images) instance.restoreImages(recovered.images);
    if (recovered.files) instance.restoreFiles(recovered.files);
    if (recovered.metadata?.inputAnnotations)
      instance.restoreInputAnnotations?.(recovered.metadata.inputAnnotations);
  }, [draft]);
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
    if (!busy) return;
    const creating = draft.creating;
    if (!creating) {
      setBusy(false);
      if (draft.createError !== undefined) setFailed(true);
      return;
    }
    let active = true;
    void creating.then((result) => {
      if (draft.creating === creating) draft.creating = undefined;
      const error =
        result && typeof result === 'object' && 'error' in result
          ? result.error
          : undefined;
      if (error !== undefined) draft.createError = error;
      if (!active) return;
      setBusy(false);
      if (error !== undefined) setFailed(true);
    });
    return () => {
      active = false;
    };
  }, [busy, draft]);
  useEffect(() => {
    if (!failed || draft.createError === undefined) return;
    if (
      reportedErrorRef.current === draft.createError ||
      draft.reportedError === draft.createError
    )
      return;
    reportedErrorRef.current = draft.createError;
    draft.reportedError = draft.createError;
    onError?.(draft.createError, t('sideTask.createFailed'));
  }, [failed, draft, onError, t]);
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
        shellModeEnabled={shellEnabled}
        oneShotShellMode
        commands={visibleCommands}
        skills={visibleSkills}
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
          const shellSubmission =
            shellEnabled &&
            (metadata?.shellMode === true ||
              (startsWithShellBang(text) && !/[\r\n]/.test(text)));
          if (
            shellSubmission &&
            (images?.length ||
              files?.length ||
              metadata?.inputAnnotations?.length)
          ) {
            onImageIngestionNotice?.(
              'warning',
              t('composerShell.attachmentsUnsupported'),
            );
            return false;
          }
          draft.createError = undefined;
          draft.reportedError = undefined;
          reportedErrorRef.current = undefined;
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
              draft.createError = undefined;
              draft.reportedError = undefined;
              onCreated(tabId, sessionId);
              commit?.();
            },
            (error: unknown) => {
              draft.creating = undefined;
              draft.createError = error;
              if (mountedRef.current) {
                setBusy(false);
                setFailed(true);
              }
              return { error };
            },
          );
          return false;
        }}
      />
    </div>
  );
}
