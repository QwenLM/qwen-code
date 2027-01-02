/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionClient,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { UseComposerCoreOptions } from './useComposerCore.js';

type Submit = UseComposerCoreOptions['onSubmit'];
type Target = Pick<
  DaemonSessionSummary,
  'sessionId' | 'workspaceCwd' | 'worktree'
>;

export function canSendAfterRestore(
  { sessionId, workspaceCwd, worktree }: Target,
  {
    allowUnknownEligibility = false,
  }: { allowUnknownEligibility?: boolean } = {},
) {
  return Boolean(
    sessionId &&
      workspaceCwd &&
      worktree?.path &&
      worktree.path !== workspaceCwd &&
      worktree.worktreeRemoved?.archiveKey &&
      (worktree.canRestore === true ||
        (allowUnknownEligibility && worktree.canRestore === undefined)),
  );
}

export function matchesRestoredCheckout(
  target: Target,
  session: Pick<
    DaemonSessionClient,
    keyof Target | 'clientId' | 'worktreeState'
  >,
) {
  return Boolean(
    session.clientId &&
      session.worktreeState === 'persisted-v1' &&
      session.sessionId === target.sessionId &&
      session.workspaceCwd === target.workspaceCwd &&
      session.worktree &&
      session.worktree.path === target.worktree?.path &&
      session.worktree.worktreeRemoved === undefined,
  );
}

export function resumeEditorSubmit(
  args: Parameters<Submit>,
  submit: Submit,
  onFailure: (error: unknown) => void,
) {
  const [, , , commit, metadata] = args;
  try {
    if (commit && metadata?.isCurrentDraft?.() && submit(...args) !== false)
      commit();
  } catch (error) {
    onFailure(error);
  }
}
