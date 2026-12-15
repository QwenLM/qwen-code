import type { Dispatch, SetStateAction } from 'react';
import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import type {
  AddDaemonSessionNotice,
  DaemonConnectionState,
  SendPromptOptions,
} from './types.js';

interface PromptApprovalDependencies {
  captureConfigOwner(
    session: DaemonSessionClient,
  ): (current?: DaemonConnectionState) => boolean;
  trackSessionConfigMutation<T>(
    session: DaemonSessionClient,
    operation: Promise<T>,
    timeoutMessage: string,
  ): Promise<T>;
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>;
  isAbortError(error: unknown): boolean;
  noticeForSession(session: DaemonSessionClient): AddDaemonSessionNotice;
  dispatchActionError(
    addNotice: AddDaemonSessionNotice,
    action: string,
    error: unknown,
    operation: 'set_approval_mode',
  ): Error;
}

// Abort dispatch if the daemon cannot apply the selected permissions.
export function createPromptApprovalHandler({
  captureConfigOwner,
  trackSessionConfigMutation,
  setConnection,
  isAbortError,
  noticeForSession,
  dispatchActionError,
}: PromptApprovalDependencies) {
  return async function applyPromptApprovalMode(
    session: DaemonSessionClient,
    options: Pick<
      SendPromptOptions,
      'approvalMode' | 'planMode' | 'onApprovalModeApplied'
    >,
    signal: AbortSignal | undefined,
    ownsSubmission: () => boolean,
    onFailure?: () => void,
  ): Promise<void> {
    if (!options.approvalMode) return;
    try {
      const isOwner = captureConfigOwner(session);
      const result = await trackSessionConfigMutation(
        session,
        session.client.setSessionApprovalMode(
          session.sessionId,
          options.approvalMode,
          {
            clientId: session.clientId,
            ...(options.planMode !== undefined
              ? { planMode: options.planMode }
              : {}),
          },
        ),
        'Set approval mode timed out',
      );
      signal?.throwIfAborted();
      if (!ownsSubmission()) {
        throw new Error('Session changed before prompt submission');
      }
      const confirmedMode =
        result.mode || (options.planMode ? 'plan' : options.approvalMode);
      if (isOwner()) {
        setConnection((current) =>
          isOwner(current)
            ? {
                ...current,
                currentMode: confirmedMode,
                planExecutionMode:
                  confirmedMode === 'plan'
                    ? (result.planExecutionMode ?? options.approvalMode)
                    : undefined,
              }
            : current,
        );
      }
      options.onApprovalModeApplied?.(result);
    } catch (error) {
      if (isAbortError(error) || !ownsSubmission()) throw error;
      onFailure?.();
      throw dispatchActionError(
        noticeForSession(session),
        'Set approval mode failed',
        error,
        'set_approval_mode',
      );
    }
  };
}
