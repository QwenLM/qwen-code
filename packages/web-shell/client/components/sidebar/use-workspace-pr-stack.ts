/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { SessionPrRetargetHandlers } from './session-pr-actions';
import {
  deriveSessionPrStackRetargetContextForPr,
  hasStackRelationship,
  STACK_DEFAULT_BRANCH_PREFETCH_SENTINEL,
} from './session-pr-stack-context';
import { trimmedBranch } from './session-stack';

export function useWorkspacePrStack({
  workspaceCwd,
  sessions,
  pr,
  decisionDefault,
  retargetSupported,
  mergeDialogOpen,
  retargetDialogOpen,
  actions,
}: {
  workspaceCwd: string;
  sessions: readonly DaemonSessionSummary[] | undefined;
  pr: DaemonSessionPrInfo | null;
  decisionDefault?: string;
  retargetSupported: boolean;
  mergeDialogOpen: boolean;
  retargetDialogOpen: boolean;
  actions: SessionPrRetargetHandlers;
}) {
  const key = JSON.stringify([workspaceCwd, pr?.number, pr?.url]);
  const [lookup, setLookup] = useState<{
    key: string;
    branch?: string;
    retried: boolean;
  }>();
  const result = lookup?.key === key ? lookup : undefined;
  const defaultBranch = trimmedBranch(decisionDefault) ?? result?.branch;
  const awaitingDefault = retargetSupported && !defaultBranch && !result;
  const pending = useRef<ReturnType<
    SessionPrRetargetHandlers['getRetargetInfo']
  > | null>(null);
  useEffect(() => {
    pending.current = null;
    setLookup((previous) => (previous?.key === key ? previous : undefined));
    return () => {
      pending.current = null;
    };
  }, [key]);

  // The dialog's mandatory live read supersedes any older prefetch and doubles
  // as the retry. Never start a parallel background read just for Change base.
  const getRetargetInfo = useCallback(
    (target: DaemonSessionPrInfo) => {
      const request = actions.getRetargetInfo(target);
      pending.current = request;
      const finish = (branch: string | undefined, keepPrevious: boolean) => {
        if (pending.current !== request) return;
        pending.current = null;
        setLookup((previous) => {
          const previousResult = previous?.key === key ? previous : undefined;
          return {
            key,
            branch: keepPrevious ? (branch ?? previousResult?.branch) : branch,
            retried: Boolean(previousResult),
          };
        });
      };
      void request.then(
        (info) => finish(trimmedBranch(info.defaultBranch), false),
        () => finish(undefined, true),
      );
      return request;
    },
    [actions, key],
  );

  const needsLookup = useMemo(
    () =>
      retargetSupported &&
      !defaultBranch &&
      !!pr &&
      hasStackRelationship(
        deriveSessionPrStackRetargetContextForPr(
          sessions,
          pr,
          STACK_DEFAULT_BRANCH_PREFETCH_SENTINEL,
        ),
      ),
    [retargetSupported, defaultBranch, pr, sessions],
  );
  useEffect(() => {
    if (!pr || !needsLookup || pending.current || retargetDialogOpen) return;
    if (result && (!mergeDialogOpen || result.retried)) return;
    void getRetargetInfo(pr);
  }, [
    getRetargetInfo,
    mergeDialogOpen,
    needsLookup,
    pr,
    retargetDialogOpen,
    result,
  ]);

  const stackContext = useMemo(() => {
    if (!pr || awaitingDefault) return undefined;
    const context = deriveSessionPrStackRetargetContextForPr(
      sessions,
      pr,
      defaultBranch,
    );
    if (defaultBranch || !context?.needsRetargetAfterUpstreamMerge)
      return context;
    return {
      ...context,
      isStackedTarget: context.targetsOpenUpstreamPr,
      needsRetargetAfterUpstreamMerge: false,
      recommendedBaseBranch: undefined,
      syncFollowUpPrompt: undefined,
    };
  }, [pr, awaitingDefault, defaultBranch, sessions]);

  return { stackContext, retargetActions: { ...actions, getRetargetInfo } };
}
