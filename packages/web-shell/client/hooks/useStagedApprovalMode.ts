import { useCallback, useMemo, useRef, useState } from 'react';
import type {
  DaemonConnectionState,
  SendPromptOptions,
} from '../daemon/session/types';
import {
  clearConfirmedStagedApprovalMode,
  getApprovalModeStorageKey,
  getApprovalModeToApply,
  getConfirmedApprovalMode,
  resolveApprovalModeView,
  updateStagedApprovalModeMap,
  type StagedApprovalMode,
} from '../utils/deferredApprovalMode';

type ModeConnection = Pick<
  DaemonConnectionState,
  'currentMode' | 'planExecutionMode' | 'sessionId' | 'workspaceCwd'
>;

export function useStagedApprovalMode(connection: ModeConnection) {
  const approvalModeStorageKey = getApprovalModeStorageKey(
    connection.sessionId,
    connection.workspaceCwd,
  );
  const confirmedApprovalMode = useMemo(
    () =>
      getConfirmedApprovalMode(
        connection.currentMode,
        connection.planExecutionMode,
      ),
    [connection.currentMode, connection.planExecutionMode],
  );
  const [stagedApprovalModes, setStagedApprovalModes] = useState<
    Map<string, StagedApprovalMode>
  >(() => new Map());
  const stagedApprovalModesRef = useRef(stagedApprovalModes);
  stagedApprovalModesRef.current = stagedApprovalModes;
  const clearStagedApprovalMode = useCallback(
    (key: string, applied: StagedApprovalMode) => {
      const next = clearConfirmedStagedApprovalMode(
        stagedApprovalModesRef.current,
        key,
        applied,
      );
      if (next === stagedApprovalModesRef.current) return;
      stagedApprovalModesRef.current = next;
      setStagedApprovalModes(next);
    },
    [],
  );
  const stagedApprovalMode = stagedApprovalModes.get(approvalModeStorageKey);
  const effectiveApprovalMode = stagedApprovalMode ?? confirmedApprovalMode;
  const currentMode = effectiveApprovalMode.planMode
    ? 'plan'
    : effectiveApprovalMode.mode;
  const executionMode = effectiveApprovalMode.mode;
  const stageApprovalMode = useCallback(
    (
      target: ModeConnection,
      selection: StagedApprovalMode,
      queued: boolean,
    ) => {
      const storageKey = getApprovalModeStorageKey(
        target.sessionId,
        target.workspaceCwd,
      );
      const confirmed = getConfirmedApprovalMode(
        target.currentMode,
        target.planExecutionMode,
      );
      const next = updateStagedApprovalModeMap(
        stagedApprovalModesRef.current,
        storageKey,
        selection,
        confirmed,
        queued,
      );
      stagedApprovalModesRef.current = next;
      setStagedApprovalModes(next);
    },
    [],
  );
  return {
    approvalModeStorageKey,
    confirmedApprovalMode,
    stagedApprovalMode,
    clearStagedApprovalMode,
    stageApprovalMode,
    currentMode,
    executionMode,
  };
}

export function useQueuedApprovalMode(
  queuedPrompts: readonly Pick<
    SendPromptOptions,
    'approvalMode' | 'planMode'
  >[],
  confirmedApprovalMode: StagedApprovalMode,
  stagedApprovalMode: StagedApprovalMode | undefined,
) {
  const hasPendingQueuedModeDiff = useMemo(
    () =>
      queuedPrompts.some(
        (prompt) =>
          prompt.approvalMode !== undefined &&
          getApprovalModeToApply(
            { mode: prompt.approvalMode, planMode: prompt.planMode === true },
            confirmedApprovalMode,
          ) !== undefined,
      ),
    [queuedPrompts, confirmedApprovalMode],
  );
  const hasPendingQueuedPromptsRef = useRef(queuedPrompts.length > 0);
  hasPendingQueuedPromptsRef.current = queuedPrompts.length > 0;
  const { isPendingNextPrompt: modePendingNextPrompt } = useMemo(
    () =>
      resolveApprovalModeView({
        confirmed: confirmedApprovalMode,
        staged: stagedApprovalMode,
        hasPendingQueuedModeDiff,
      }),
    [confirmedApprovalMode, stagedApprovalMode, hasPendingQueuedModeDiff],
  );

  return {
    hasPendingQueuedModeDiff,
    modePendingNextPrompt,
    hasPendingQueuedPromptsRef,
  };
}

export function promptApprovalOptions(
  captured: StagedApprovalMode,
  connection: ModeConnection,
  sessionId: string | undefined,
  clear: (key: string, applied: StagedApprovalMode) => void,
): Pick<
  SendPromptOptions,
  'approvalMode' | 'planMode' | 'onApprovalModeApplied'
> {
  const pending = getApprovalModeToApply(
    captured,
    getConfirmedApprovalMode(
      connection.currentMode,
      connection.planExecutionMode,
    ),
  );
  if (!pending) return {};
  const key = getApprovalModeStorageKey(sessionId, connection.workspaceCwd);
  return {
    approvalMode: pending.mode,
    planMode: pending.planMode,
    onApprovalModeApplied(result) {
      clear(
        key,
        getConfirmedApprovalMode(
          result.mode || (pending.planMode ? 'plan' : pending.mode),
          result.planExecutionMode ?? pending.mode,
        ),
      );
    },
  };
}
