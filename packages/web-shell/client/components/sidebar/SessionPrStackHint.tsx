/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { GitBranchIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import type { SessionPrStackRetargetContext } from './session-pr-stack-context';

export interface SessionPrStackHintProps {
  stackContext: SessionPrStackRetargetContext | undefined;
  prNumber: number;
}

/**
 * Renders a compact stack base-branch cue inside the session PR popover only
 * when the PR targets a non-trunk stack branch or an upstream PR has merged.
 * Returns null for ordinary PRs targeting the default branch.
 */
export function SessionPrStackHint({
  stackContext,
  prNumber,
}: SessionPrStackHintProps) {
  const { t } = useI18n();
  if (!stackContext) return null;

  if (
    stackContext.needsRetargetAfterUpstreamMerge &&
    stackContext.upstreamPr &&
    stackContext.baseRefName
  ) {
    return (
      <div
        className="flex items-start gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs text-amber-800 dark:text-amber-300"
        data-web-shell-session-pr-stack-hint="upstream-merged"
        data-web-shell-session-pr-stack-pr={prNumber}
      >
        <GitBranchIcon className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
        <span className="[overflow-wrap:anywhere]">
          {t('sidebar.sessionPrStackUpstreamMergedHint', {
            number: stackContext.upstreamPr.number,
            base: stackContext.baseRefName,
          })}
        </span>
      </div>
    );
  }

  if (
    stackContext.targetsOpenUpstreamPr &&
    stackContext.upstreamPr &&
    stackContext.baseRefName
  ) {
    return (
      <div
        className="flex items-start gap-1.5 rounded-md border border-border/60 bg-muted/40 px-2 py-1 text-xs text-muted-foreground"
        data-web-shell-session-pr-stack-hint="open-upstream"
        data-web-shell-session-pr-stack-pr={prNumber}
      >
        <GitBranchIcon className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
        <span className="[overflow-wrap:anywhere]">
          {t('sidebar.sessionPrStackTargetsOpenUpstream', {
            number: stackContext.upstreamPr.number,
            base: stackContext.baseRefName,
          })}
        </span>
      </div>
    );
  }

  if (stackContext.isStackedTarget && stackContext.baseRefName) {
    return (
      <div
        className="flex items-center gap-1 text-xs text-muted-foreground"
        data-web-shell-session-pr-stack-hint="non-trunk-base"
        data-web-shell-session-pr-stack-pr={prNumber}
      >
        <GitBranchIcon className="size-3 shrink-0" aria-hidden="true" />
        <span className="font-mono text-[11px] [overflow-wrap:anywhere]">
          {t('sidebar.sessionPrBaseLabel', {
            branch: stackContext.baseRefName,
          })}
        </span>
      </div>
    );
  }

  return null;
}
