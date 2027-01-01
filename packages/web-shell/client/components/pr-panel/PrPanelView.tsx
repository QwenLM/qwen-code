/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
  WORKSPACE_GITHUB_PR_DECISION_CAPABILITY,
  WORKSPACE_GITHUB_PR_FILE_DIFF_CAPABILITY,
  WORKSPACE_GITHUB_PR_RETARGET_CAPABILITY,
  WORKSPACE_GITHUB_PR_REVIEW_GUIDE_CAPABILITY,
  WORKSPACE_GITHUB_PR_VIEWED_FILES_CAPABILITY,
  changeWorkspaceGitHubPrState,
  disableWorkspaceGitHubPrAutoMerge,
  dismissWorkspaceGitHubPrReview,
  enableWorkspaceGitHubPrAutoMerge,
  fetchWorkspaceGitHubPrDecision,
  getWorkspaceGitHubPrMergeInfo,
  getWorkspaceGitHubPrRetargetInfo,
  listWorkspaceGitHubPrBlockingReviews,
  mergeWorkspaceGitHubPr,
  rerunWorkspaceGitHubPrFailedChecks,
  retargetWorkspaceGitHubPr,
  setWorkspaceGitHubPrFileViewed,
  submitWorkspaceGitHubPrReview,
  updateWorkspaceGitHubPrBranch,
  updateWorkspaceGitHubPrLabels,
  type DaemonGitHubPrCheckItem,
  type DaemonGitHubPrDecision,
  type DaemonGitHubPrDecisionResponse,
  type DaemonGitHubPullRequestChecks,
  type DaemonGitHubPullRequestFile,
  type DaemonGitHubPullRequestFileViewedState,
  type DaemonGitHubRepoPermission,
  type DaemonPrAutomationReport,
  type DaemonSessionPrInfo,
} from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  AlertCircleIcon,
  ArrowRightIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  Link2Icon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  RefreshCwIcon,
  RotateCwIcon,
  ShieldCheckIcon,
  TagIcon,
  XCircleIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { getDaemonErrorCode } from '../../daemon/session/session-context';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { writeClipboardText } from '../../utils/clipboard';
import { timeAgo } from '../../utils/timeAgo';
import { AutofixPrActionButton } from '../autofixPr/AutofixPrActionButton';
import { SubmitPrReviewDialog } from '../dialogs/SubmitPrReviewDialog';
import { syncWorkspacePrHandledInEventInbox } from '../event-inbox/event-inbox-pr-sync';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import { DismissPrReviewDialog } from '../sidebar/DismissPrReviewDialog';
import { MergePrDialog } from '../sidebar/MergePrDialog';
import { RetargetPrDialog } from '../sidebar/RetargetPrDialog';
import {
  extractPrActionErrorMessage,
  type SessionPrActionHandlers,
  type SessionPrMergeHandlers,
  type SessionPrRetargetHandlers,
} from '../sidebar/session-pr-actions';
import {
  STACK_DEFAULT_BRANCH_PREFETCH_SENTINEL,
  deriveSessionPrStackRetargetContextForPr,
  formatPrMergeSuccess,
  hasStackRelationship,
  useStackCatalogSessions,
} from '../sidebar/session-pr-stack-context';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { PrDiscussionTimeline } from './PrDiscussionTimeline';
import { PrDependencyCandidate } from './PrDependencyCandidate';
import { PrReviewGuideSection } from './PrReviewGuideSection';
import type { PrPanelSection } from './pr-link';
import {
  PrPanelChangesSection,
  PrPanelChecksDetails,
  PrPanelReportsSection,
  SafeExternalLink,
  isSafeHttpUrl,
  type FilesLoadState,
} from './PrPanelSections';
import {
  allocateDiscussionActionSeq,
  applyReactionGroupsToDiscussion,
  applyReviewThreadReplyToDiscussion,
  applyReviewThreadResolutionToDiscussion,
  createEmptyDiscussionActionLedger,
  reconcileDiscussionActions,
  usePrDiscussionActions,
  type PendingDiscussionActionLedger,
} from './pr-discussion-reconcile.js';
import type {
  PrCreateCommentResult,
  PrDiscussionAddToChatPayload,
  PrDiscussionComment,
  PrDiscussionData,
  PrDiscussionResponse,
  PrReactionContent,
  PrReactionGroup,
  PrReactionMutationResult,
  PrReviewThreadComment,
  PrReviewThreadReplyResult,
  PrReviewThreadResolutionResult,
} from './pr-discussion-types.js';
import type { PrPanelDraftStore, PrPostedComment } from './pr-panel-drafts';
import type { PrFileDiffFetcher } from './pr-file-diff-types.js';
import { parseGitHubPrUrl } from './pr-link';
import styles from './PrPanelView.module.css';

export type { PrPanelSection };

export interface PrPanelMetadata {
  title: string;
  state: DaemonGitHubPrDecision['state'];
  isDraft: boolean;
  checks: DaemonGitHubPullRequestChecks;
}

export interface PrPanelViewProps {
  workspaceCwd: string;
  prNumber: number;
  prUrl: string;
  repo?: string;
  initialTitle?: string;
  initialSection?: PrPanelSection;
  initialFragment?: string;
  navigationSeq?: number;
  now?: number;
  onMetadataLoaded?: (meta: PrPanelMetadata) => void;
  onAddToChatText?: (text: string) => void;
  formatDiscussionAddToChat?: (
    prNumber: number,
    payload: PrDiscussionAddToChatPayload,
  ) => string;
  formatReportAddToChat?: (
    prNumber: number,
    report: DaemonPrAutomationReport,
  ) => string;
  formatFileAddToChat?: (
    prNumber: number,
    file: DaemonGitHubPullRequestFile,
  ) => string;
  discussionSupported?: boolean;
  fetchDiscussion?: (opts: {
    refresh?: boolean;
    before?: string;
    signal?: AbortSignal;
  }) => Promise<PrDiscussionResponse>;
  createComment?: (
    body: string,
    repo: string,
  ) => Promise<PrCreateCommentResult>;
  discussionActionsSupported?: boolean;
  replyToReviewThread?: (
    threadId: string,
    body: string,
    repo?: string,
  ) => Promise<PrReviewThreadReplyResult>;
  setReviewThreadResolution?: (
    threadId: string,
    resolved: boolean,
    repo?: string,
  ) => Promise<PrReviewThreadResolutionResult>;
  toggleReaction?: (
    subjectId: string,
    content: PrReactionContent,
    action: 'add' | 'remove',
    repo?: string,
  ) => Promise<PrReactionMutationResult>;
  fileDiffSupported?: boolean;
  fetchFileDiff?: PrFileDiffFetcher;
  draftStore?: PrPanelDraftStore | null;
}

interface PendingViewedMutation {
  token: number;
  previousState: DaemonGitHubPullRequestFileViewedState | undefined;
  prKey: string;
  headSha: string;
  expectedPrNodeId?: string;
}

interface DeferredViewedOutcome {
  prKey: string;
  headSha: string;
  expectedPrNodeId?: string;
  state: DaemonGitHubPullRequestFileViewedState | undefined;
  prNodeId?: string;
}

const WRITE_PERMS = new Set<DaemonGitHubRepoPermission>([
  'admin',
  'maintain',
  'write',
]);
const TRIAGE_PERMS = new Set<DaemonGitHubRepoPermission>([
  'admin',
  'maintain',
  'write',
  'triage',
]);
const CHECK_RANKS: Record<DaemonGitHubPrCheckItem['status'], number> = {
  failing: 0,
  pending: 1,
  passing: 2,
  skipped: 3,
};
const CHECKS_TONES: Record<DaemonGitHubPullRequestChecks, string> = {
  failing: styles.pillDanger,
  pending: styles.pillWarning,
  passing: styles.pillSuccess,
  none: styles.pillNeutral,
};

const REPOSITORY_CHANGED_MESSAGE =
  'The repository changed during the request. Reload the pull request and try again.';

function daemonErrorMessage(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const body = (err as { body?: unknown }).body;
  const msg =
    body && typeof body === 'object'
      ? (body as { error?: unknown }).error
      : undefined;
  if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 240);
  if (err instanceof Error && err.message.trim()) {
    return err.message.trim().slice(0, 240);
  }
  return null;
}

function normalizeGitHubPrUrl(url: string | undefined): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    return `${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, '').toLowerCase()}`;
  } catch {
    return url.trim().toLowerCase();
  }
}

function sameGitHubPullRequestUrl(
  left: string | undefined,
  right: string | undefined,
): boolean {
  if (!left || !right) return true;
  try {
    const a = new URL(left);
    const b = new URL(right);
    return (
      a.host.toLowerCase() === b.host.toLowerCase() &&
      a.pathname.replace(/\/+$/, '').toLowerCase() ===
        b.pathname.replace(/\/+$/, '').toLowerCase()
    );
  } catch {
    return left === right;
  }
}

function mergeGatePillClass(
  status: DaemonGitHubPrDecision['mergeStateStatus'],
  mergeable: DaemonGitHubPrDecision['mergeable'],
): string {
  if (mergeable === 'conflicting' || status === 'dirty') {
    return styles.pillDanger;
  }
  if (status === 'clean') return styles.pillSuccess;
  if (status === 'behind' || status === 'blocked' || status === 'unstable') {
    return styles.pillWarning;
  }
  return styles.pillNeutral;
}

function quoteExcerpt(text: string, maxChars = 1200): string {
  const s = text.trim();
  const clipped = s.length > maxChars ? `${s.slice(0, maxChars)}…` : s;
  return clipped
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

function defaultFormatDiscussionAddToChat(
  prNumber: number,
  p: PrDiscussionAddToChatPayload,
): string {
  const loc = p.path
    ? p.line !== undefined
      ? `${p.path}:${p.line}`
      : p.path
    : 'review thread';
  const heading =
    p.kind === 'pr_body'
      ? `PR #${prNumber} description by @${p.author}:`
      : p.kind === 'review_thread'
        ? `PR #${prNumber} review thread on \`${loc}\` by @${p.author}:`
        : p.kind === 'review'
          ? `PR #${prNumber} review${p.state ? ` (${p.state})` : ''} by @${p.author}:`
          : `PR #${prNumber} comment by @${p.author}:`;
  return [
    heading,
    ...(p.commentUrl ? [p.commentUrl] : []),
    ...(p.body.trim() ? [quoteExcerpt(p.body)] : []),
  ].join('\n');
}

function mergeCommentsById(
  older: readonly PrDiscussionComment[],
  existing: readonly PrDiscussionComment[],
): PrDiscussionComment[] {
  const seen = new Set<string>();
  const merged: PrDiscussionComment[] = [];
  for (const item of [...older, ...existing]) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged.sort((left, right) => {
    const byTime = Date.parse(left.createdAt) - Date.parse(right.createdAt);
    if (byTime !== 0) return byTime;
    if (left.id === right.id) return 0;
    return left.id < right.id ? -1 : 1;
  });
}

function computeActionFlags(
  decision: DaemonGitHubPrDecision | undefined,
  actionsSupported: boolean,
  retargetSupported: boolean,
  rerunnableCount: number,
  filesHeadMismatch: boolean,
) {
  const isOpenOrDraft =
    decision !== undefined &&
    (decision.state === 'open' || decision.state === 'draft');
  const canWrite =
    decision !== undefined &&
    (WRITE_PERMS.has(decision.viewerPermission) ||
      decision.viewerCanMergeAsAdmin === true);
  const canTriage =
    decision !== undefined &&
    (TRIAGE_PERMS.has(decision.viewerPermission) || canWrite);
  const canChangeState =
    actionsSupported &&
    decision !== undefined &&
    canWrite &&
    decision.state !== 'merged';
  const canDismiss =
    actionsSupported &&
    isOpenOrDraft &&
    canWrite &&
    (decision?.blockingReviews.length ?? 0) > 0;
  const canUpdateBranch =
    actionsSupported &&
    isOpenOrDraft &&
    canWrite &&
    Boolean(decision?.headSha) &&
    decision?.mergeable !== 'conflicting';
  const canRerunCi =
    actionsSupported &&
    isOpenOrDraft &&
    canWrite &&
    Boolean(decision?.headSha) &&
    rerunnableCount > 0;
  const canEditLabels = actionsSupported && canTriage;
  const canConvertToDraft =
    canChangeState && isOpenOrDraft && !decision?.isDraft;
  const canRetarget = retargetSupported && isOpenOrDraft && canWrite;
  const canClosePr = canChangeState && isOpenOrDraft;
  const canReopenPr = canChangeState && decision?.state === 'closed';
  return {
    isOpenOrDraft,
    canWrite,
    canSubmitReview:
      actionsSupported &&
      isOpenOrDraft &&
      Boolean(decision?.headSha) &&
      !filesHeadMismatch,
    canMerge:
      actionsSupported &&
      decision?.state === 'open' &&
      !decision.isDraft &&
      canWrite &&
      !filesHeadMismatch,
    canMarkReadyPrimary:
      actionsSupported &&
      Boolean(decision?.isDraft) &&
      canWrite &&
      decision?.state !== 'merged',
    canDismiss,
    canUpdateBranch,
    canRetarget,
    canRerunCi,
    canEditLabels,
    canConvertToDraft,
    canClosePr,
    canReopenPr,
    hasOverflowActions:
      canDismiss ||
      canUpdateBranch ||
      canRetarget ||
      canRerunCi ||
      canEditLabels ||
      canConvertToDraft ||
      canReopenPr ||
      canClosePr,
  };
}

function renderStateBadge(
  state: DaemonGitHubPrDecision['state'],
  isDraft: boolean | undefined,
  t: (k: string) => string,
) {
  if (state === 'merged') {
    return (
      <span
        className={`${styles.stateBadge} ${styles.stateMerged}`}
        data-testid="pr-panel-state"
      >
        <GitMergeIcon size={12} aria-hidden="true" />
        {t('githubPrDetail.state.merged')}
      </span>
    );
  }
  if (state === 'closed') {
    return (
      <span
        className={`${styles.stateBadge} ${styles.stateClosed}`}
        data-testid="pr-panel-state"
      >
        <GitPullRequestClosedIcon size={12} aria-hidden="true" />
        {t('githubPrDetail.state.closed')}
      </span>
    );
  }
  if (state === 'draft' || isDraft) {
    return (
      <span
        className={`${styles.stateBadge} ${styles.stateDraft}`}
        data-testid="pr-panel-state"
      >
        <GitPullRequestDraftIcon size={12} aria-hidden="true" />
        {t('githubPrDetail.state.draft')}
      </span>
    );
  }
  return (
    <span
      className={`${styles.stateBadge} ${styles.stateOpen}`}
      data-testid="pr-panel-state"
    >
      <GitPullRequestIcon size={12} aria-hidden="true" />
      {t('githubPrDetail.state.open')}
    </span>
  );
}

export function PrPanelView({
  workspaceCwd,
  prNumber,
  prUrl,
  repo,
  initialTitle,
  initialSection = 'summary',
  initialFragment,
  navigationSeq,
  now,
  onMetadataLoaded,
  onAddToChatText,
  formatDiscussionAddToChat,
  formatReportAddToChat,
  formatFileAddToChat,
  discussionSupported = false,
  fetchDiscussion,
  createComment,
  discussionActionsSupported = false,
  replyToReviewThread,
  setReviewThreadResolution,
  toggleReaction,
  fileDiffSupported,
  fetchFileDiff,
  draftStore,
}: PrPanelViewProps) {
  const { client, capabilities } = useWorkspace();
  const { t, language } = useI18n();
  const [linkCopied, flashLinkCopied] = useCopiedFlash();

  const syncPrHandledInEventInbox = useCallback(
    (includeMergeReady = false, expectedHeadSha?: string) => {
      if (!expectedHeadSha) return;
      const cachedSessions = client
        ? getSessionCatalogStore(client).peekWorkspaceSessions(workspaceCwd)
        : undefined;
      void syncWorkspacePrHandledInEventInbox({
        sessions: cachedSessions,
        workspaceCwd,
        prUrl,
        includeMergeReady,
        expectedHeadSha,
        client,
        workspaces: capabilities?.workspaces,
      });
    },
    [capabilities?.workspaces, client, prUrl, workspaceCwd],
  );

  const decisionSupported =
    capabilities?.features?.includes(
      WORKSPACE_GITHUB_PR_DECISION_CAPABILITY,
    ) === true;
  const actionsSupported =
    capabilities?.features?.includes(WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY) ===
    true;
  const retargetSupported =
    capabilities?.features?.includes(
      WORKSPACE_GITHUB_PR_RETARGET_CAPABILITY,
    ) === true;
  const guideSupported =
    capabilities?.features?.includes(
      WORKSPACE_GITHUB_PR_REVIEW_GUIDE_CAPABILITY,
    ) === true;
  const viewedFilesSupported =
    capabilities?.features?.includes(
      WORKSPACE_GITHUB_PR_VIEWED_FILES_CAPABILITY,
    ) === true;
  const effectiveFileDiffSupported =
    fileDiffSupported ??
    capabilities?.features?.includes(
      WORKSPACE_GITHUB_PR_FILE_DIFF_CAPABILITY,
    ) === true;

  const [guideMounted, setGuideMounted] = useState(initialSection === 'guide');
  const [guideRefreshSeq, setGuideRefreshSeq] = useState(0);

  const [tickNow, setTickNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (now !== undefined) return;
    const timer = window.setInterval(
      () => setTickNow(Math.floor(Date.now() / 1000)),
      60_000,
    );
    return () => window.clearInterval(timer);
  }, [now]);
  const effectiveNow = now ?? tickNow;

  const [activeSection, setActiveSection] =
    useState<PrPanelSection>(initialSection);
  const [decisionResponse, setDecisionResponse] =
    useState<DaemonGitHubPrDecisionResponse | null>(null);
  const [decisionLoading, setDecisionLoading] = useState(decisionSupported);
  const [refreshing, setRefreshing] = useState(false);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [discussion, setDiscussion] = useState<PrDiscussionData | null>(null);
  const [discussionWorkspace, setDiscussionWorkspace] = useState<string>();
  const [conversationTarget, setConversationTarget] = useState('');
  const [discussionLoading, setDiscussionLoading] = useState(false);
  const [discussionError, setDiscussionError] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [filesState, setFilesState] = useState<FilesLoadState>({
    kind: 'idle',
  });
  const [pendingViewedPaths, setPendingViewedPaths] = useState<Set<string>>(
    () => new Set(),
  );
  const [diffHeadMismatch, setDiffHeadMismatch] = useState(false);
  const [filesEpoch, setFilesEpoch] = useState(0);
  const [manualRefreshEpoch, setManualRefreshEpoch] = useState(0);
  const [pendingServerDiffRefresh, setPendingServerDiffRefresh] =
    useState(false);
  const [fileFilterQuery, setFileFilterQuery] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);
  const [reviewDialogOpen, setReviewDialogOpen] = useState(false);
  const [mergeDialogOpen, setMergeDialogOpen] = useState(false);
  const [dismissDialogOpen, setDismissDialogOpen] = useState(false);
  const [retargetDialogOpen, setRetargetDialogOpen] = useState(false);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const [labelsEditorOpen, setLabelsEditorOpen] = useState(false);
  const [newLabelInput, setNewLabelInput] = useState('');
  const [checksOpen, setChecksOpen] = useState(false);
  const [expandedReportIds, setExpandedReportIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [retargetDefaultBranch, setRetargetDefaultBranch] = useState<
    string | undefined
  >(undefined);

  const summaryTabRef = useRef<HTMLButtonElement>(null);
  const retargetDefaultBranchKeyRef = useRef<string | undefined>(undefined);
  const decisionGenRef = useRef(0);
  const decisionAbortRef = useRef<AbortController | null>(null);
  const decisionResponseRef = useRef<DaemonGitHubPrDecisionResponse | null>(
    null,
  );
  decisionResponseRef.current = decisionResponse;
  const discussionGenRef = useRef(0);
  const discussionAbortRef = useRef<AbortController | null>(null);
  const olderAbortRef = useRef<AbortController | null>(null);
  const loadingOlderRef = useRef(false);
  const discussionInFlightRef = useRef(false);
  const discussionRef = useRef<PrDiscussionData | null>(null);
  const conversationTargetRef = useRef('');
  const canSubmitCommentRef = useRef(false);
  const discussionResetSeqRef = useRef(0);
  const discussionActionLedgerRef = useRef<PendingDiscussionActionLedger>(
    createEmptyDiscussionActionLedger(),
  );
  const activePrKeyRef = useRef('');
  activePrKeyRef.current = `${workspaceCwd}\u0000${repo ?? ''}\u0000${prNumber}`;
  const postedCommentsRef = useRef<
    Array<{ comment: PrDiscussionComment; postedAtSeq: number }>
  >([]);
  const decisionHeadShaRef = useRef<string | null>(null);
  const actionExpectedHeadRef = useRef<string | null>(null);
  const pendingViewedMutationsRef = useRef<Map<string, PendingViewedMutation>>(
    new Map(),
  );
  const nextViewedMutationTokenRef = useRef(0);
  const deferredViewedOutcomesRef = useRef<Map<string, DeferredViewedOutcome>>(
    new Map(),
  );
  const activeFilesHeadShaRef = useRef('');
  const lastKnownViewedByHeadRef = useRef<{
    headSha: string;
    byPath: Map<string, DaemonGitHubPullRequestFileViewedState>;
    prNodeId?: string;
  } | null>(null);
  const filesHeadShaRef = useRef<string | null>(null);
  const filesRepositoryChangePausedRef = useRef(false);
  const headMismatchLatchedRef = useRef(false);
  const mismatchDecisionHeadRef = useRef<string | null | undefined>(undefined);
  const filesGenRef = useRef(0);
  const activeFilesFetchGenRef = useRef<number | null>(null);
  const readyFilesGenRef = useRef(0);
  const aliveRef = useRef(true);
  const filesStateRef = useRef<FilesLoadState>(filesState);
  filesStateRef.current = filesState;
  const viewedPrKeyRef = useRef(`${workspaceCwd}\u0000${prNumber}`);
  viewedPrKeyRef.current = `${workspaceCwd}\u0000${prNumber}`;
  const clientRef = useRef(client);
  clientRef.current = client;
  const onMetadataLoadedRef = useRef(onMetadataLoaded);
  onMetadataLoadedRef.current = onMetadataLoaded;
  const fetchDiscussionRef = useRef(fetchDiscussion);
  fetchDiscussionRef.current = fetchDiscussion;

  const decision = decisionResponse?.decision;
  const catalogSessions = useStackCatalogSessions(
    workspaceCwd,
    (retargetSupported || actionsSupported) && decision !== undefined,
  );
  const effectivePrUrl = decision?.url || discussion?.url || prUrl;
  const target = useMemo(
    () => parseGitHubPrUrl(effectivePrUrl),
    [effectivePrUrl],
  );
  const actionRepo =
    repo || (target?.number === prNumber ? target.repoSlug : undefined);
  const discussionIdentityKey = useMemo(() => {
    const repoKey = (target?.repoSlug ?? repo ?? '').toLowerCase();
    return `${workspaceCwd}\u0000${repoKey}\u0000${prNumber}`;
  }, [target, prNumber, repo, workspaceCwd]);

  const clearPendingViewedMutations = useCallback(() => {
    pendingViewedMutationsRef.current.clear();
    deferredViewedOutcomesRef.current.clear();
    if (aliveRef.current) setPendingViewedPaths(new Set());
  }, []);

  const invalidateFilesForRepositoryChange = useCallback(
    (detail: string | null = REPOSITORY_CHANGED_MESSAGE) => {
      filesGenRef.current += 1;
      filesHeadShaRef.current = null;
      readyFilesGenRef.current = 0;
      headMismatchLatchedRef.current = false;
      mismatchDecisionHeadRef.current = undefined;
      filesRepositoryChangePausedRef.current = true;
      const nextState: FilesLoadState = {
        kind: 'error',
        cliUnavailable: false,
        detail,
      };
      filesStateRef.current = nextState;
      setFilesState(nextState);
      setFilesEpoch((n) => n + 1);
      activeFilesHeadShaRef.current = '';
      activeFilesFetchGenRef.current = null;
      clearPendingViewedMutations();
      lastKnownViewedByHeadRef.current = null;
      setDiffHeadMismatch(false);
      setPendingServerDiffRefresh(false);
      setFileFilterQuery('');
    },
    [clearPendingViewedMutations],
  );

  const resumeFilesAfterTargetConfirmed = useCallback(() => {
    if (!filesRepositoryChangePausedRef.current) return;
    filesRepositoryChangePausedRef.current = false;
    filesStateRef.current = { kind: 'idle' };
    setFilesState({ kind: 'idle' });
  }, []);

  const resetDiscussion = useCallback(() => {
    discussionAbortRef.current?.abort();
    olderAbortRef.current?.abort();
    loadingOlderRef.current = false;
    discussionGenRef.current += 1;
    discussionResetSeqRef.current += 1;
    discussionRef.current = null;
    conversationTargetRef.current = '';
    postedCommentsRef.current = [];
    discussionActionLedgerRef.current = createEmptyDiscussionActionLedger();
    setConversationTarget('');
    setDiscussion(null);
    setDiscussionError(null);
    setDiscussionLoading(false);
    setLoadingOlder(false);
  }, []);

  const clearTargetDialogs = useCallback(() => {
    setReviewDialogOpen(false);
    setMergeDialogOpen(false);
    setDismissDialogOpen(false);
    setRetargetDialogOpen(false);
    setConfirmCloseOpen(false);
    setLabelsEditorOpen(false);
    setNewLabelInput('');
  }, []);

  const invalidateStaleRepositoryState = useCallback(
    (detail: string | null = REPOSITORY_CHANGED_MESSAGE) => {
      decisionAbortRef.current?.abort();
      decisionHeadShaRef.current = null;
      decisionResponseRef.current = null;
      setDecisionResponse(null);
      clearTargetDialogs();
      invalidateFilesForRepositoryChange(detail);
      resetDiscussion();
    },
    [clearTargetDialogs, invalidateFilesForRepositoryChange, resetDiscussion],
  );

  const handleRepositoryChanged = useCallback(
    (message: string = REPOSITORY_CHANGED_MESSAGE) => {
      invalidateStaleRepositoryState(message);
      setDecisionError(message);
      if (!decisionSupported) setDiscussionError(message);
    },
    [decisionSupported, invalidateStaleRepositoryState],
  );

  const activateConversationTarget = useCallback(
    (url: string, source: 'decision' | 'discussion'): boolean => {
      const normalized = normalizeGitHubPrUrl(url);
      if (!normalized) return false;
      const previous = conversationTargetRef.current;
      if (previous === normalized) return false;
      conversationTargetRef.current = normalized;
      setConversationTarget(normalized);
      clearTargetDialogs();
      if (previous === '') return false;
      discussionResetSeqRef.current += 1;
      postedCommentsRef.current = [];
      invalidateFilesForRepositoryChange();
      const current = discussionRef.current;
      if (current && normalizeGitHubPrUrl(current.url) !== normalized) {
        discussionRef.current = null;
        setDiscussion(null);
        setDiscussionError(null);
      }
      if (source !== 'discussion') return false;
      const currentDecision = decisionResponseRef.current?.decision;
      if (
        currentDecision &&
        normalizeGitHubPrUrl(currentDecision.url) !== normalized
      ) {
        decisionAbortRef.current?.abort();
        decisionHeadShaRef.current = null;
        decisionResponseRef.current = null;
        setDecisionResponse(null);
        setLabelsEditorOpen(false);
        setDecisionError(null);
        return true;
      }
      return false;
    },
    [clearTargetDialogs, invalidateFilesForRepositoryChange],
  );

  const rememberConfirmedViewedState = useCallback(
    (
      headSha: string,
      filePath: string,
      state: DaemonGitHubPullRequestFileViewedState | undefined,
      prNodeId?: string,
    ) => {
      if (!headSha) return;
      const existing = lastKnownViewedByHeadRef.current;
      const byPath =
        existing && existing.headSha === headSha
          ? new Map(existing.byPath)
          : new Map<string, DaemonGitHubPullRequestFileViewedState>();
      if (state === undefined) byPath.delete(filePath);
      else byPath.set(filePath, state);
      lastKnownViewedByHeadRef.current = {
        headSha,
        byPath,
        prNodeId: prNodeId ?? existing?.prNodeId,
      };
    },
    [],
  );

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const loadDecision = useCallback(
    async (refresh: boolean) => {
      if (!decisionSupported) {
        setDecisionLoading(false);
        setRefreshing(false);
        return;
      }
      decisionAbortRef.current?.abort();
      const controller = new AbortController();
      decisionAbortRef.current = controller;
      const gen = ++decisionGenRef.current;
      const targetAtStart = conversationTargetRef.current;
      if (refresh) setRefreshing(true);
      else setDecisionLoading(true);
      setDecisionError(null);
      try {
        const data = await fetchWorkspaceGitHubPrDecision(
          clientRef.current,
          workspaceCwd,
          prNumber,
          { ...(repo ? { repo } : {}), refresh, signal: controller.signal },
        );
        if (controller.signal.aborted || decisionGenRef.current !== gen) return;
        const fetchedTarget = normalizeGitHubPrUrl(data.decision.url);
        const currentTarget = conversationTargetRef.current;
        if (
          currentTarget !== '' &&
          fetchedTarget !== '' &&
          fetchedTarget !== currentTarget &&
          currentTarget !== targetAtStart
        ) {
          if (targetAtStart === '') {
            handleRepositoryChanged();
          }
          return;
        }
        activateConversationTarget(data.decision.url, 'decision');
        const nextHeadSha = data.decision.headSha ?? null;
        const prevDecisionHeadSha = decisionHeadShaRef.current;
        const loadedFilesHeadSha = filesHeadShaRef.current;
        decisionHeadShaRef.current = nextHeadSha;
        if (
          (prevDecisionHeadSha !== null &&
            prevDecisionHeadSha !== nextHeadSha) ||
          (loadedFilesHeadSha !== null &&
            nextHeadSha !== null &&
            loadedFilesHeadSha !== nextHeadSha)
        ) {
          filesGenRef.current += 1;
          filesHeadShaRef.current = null;
          activeFilesHeadShaRef.current = '';
          activeFilesFetchGenRef.current = null;
          clearPendingViewedMutations();
          filesStateRef.current = { kind: 'idle' };
          readyFilesGenRef.current = 0;
          setDiffHeadMismatch(false);
          setFilesState({ kind: 'idle' });
        }
        decisionResponseRef.current = data;
        setDecisionResponse(data);
        resumeFilesAfterTargetConfirmed();
        onMetadataLoadedRef.current?.({
          title: data.decision.title,
          state: data.decision.state,
          isDraft: data.decision.isDraft,
          checks: data.decision.checks.overall,
        });
      } catch (err) {
        if (controller.signal.aborted || decisionGenRef.current !== gen) return;
        if (getDaemonErrorCode(err) === 'github_repository_changed') {
          handleRepositoryChanged(extractPrActionErrorMessage(err));
        } else {
          setDecisionError(extractPrActionErrorMessage(err));
        }
      } finally {
        if (decisionGenRef.current === gen && aliveRef.current) {
          setDecisionLoading(false);
          setRefreshing(false);
        }
      }
    },
    [
      decisionSupported,
      workspaceCwd,
      prNumber,
      repo,
      clearPendingViewedMutations,
      handleRepositoryChanged,
      resumeFilesAfterTargetConfirmed,
      activateConversationTarget,
    ],
  );

  const hasDiscussionFetcher = Boolean(fetchDiscussion);
  const loadDiscussion = useCallback(
    async (refresh: boolean) => {
      const fetcher = fetchDiscussionRef.current;
      if (!discussionSupported || !hasDiscussionFetcher || !fetcher) {
        setDiscussionLoading(false);
        return;
      }
      discussionAbortRef.current?.abort();
      const controller = new AbortController();
      discussionAbortRef.current = controller;
      const gen = ++discussionGenRef.current;
      const startedAtSeq = allocateDiscussionActionSeq();
      const targetAtStart = conversationTargetRef.current;
      discussionInFlightRef.current = true;
      olderAbortRef.current?.abort();
      loadingOlderRef.current = false;
      setLoadingOlder(false);
      setDiscussionLoading(true);
      setDiscussionError(null);
      try {
        const res = await fetcher({ refresh, signal: controller.signal });
        if (controller.signal.aborted || discussionGenRef.current !== gen) {
          return;
        }
        const fetched = res.discussion;
        const fetchedTarget = normalizeGitHubPrUrl(fetched.url);
        const currentTarget = conversationTargetRef.current;
        if (
          currentTarget !== '' &&
          fetchedTarget !== '' &&
          fetchedTarget !== currentTarget &&
          currentTarget !== targetAtStart
        ) {
          if (targetAtStart === '') {
            handleRepositoryChanged();
          }
          return;
        }
        if (!decisionSupported) setDecisionError(null);
        const invalidatedDecision = activateConversationTarget(
          fetched.url,
          'discussion',
        );
        // Reconcile only comments whose write completed after this GET began;
        // a refresh started after submission is authoritative and must allow
        // deletions on GitHub to disappear.
        const stillNewerPosted = postedCommentsRef.current.filter(
          (entry) =>
            entry.postedAtSeq > startedAtSeq &&
            !fetched.comments.some((c) => c.id === entry.comment.id),
        );
        postedCommentsRef.current = stillNewerPosted;
        const withComments =
          stillNewerPosted.length > 0
            ? {
                ...fetched,
                comments: mergeCommentsById(
                  fetched.comments,
                  stillNewerPosted.map((entry) => entry.comment),
                ),
                commentsTotalCount:
                  fetched.commentsTotalCount !== undefined
                    ? fetched.commentsTotalCount + stillNewerPosted.length
                    : undefined,
              }
            : fetched;
        const reconciled = reconcileDiscussionActions(
          withComments,
          startedAtSeq,
          discussionActionLedgerRef.current,
        );
        discussionActionLedgerRef.current = reconciled.nextLedger;
        discussionRef.current = reconciled.discussion;
        setDiscussionWorkspace(res.workspaceCwd);
        setDiscussion(reconciled.discussion);
        if (!decisionSupported) resumeFilesAfterTargetConfirmed();
        if (invalidatedDecision && decisionSupported) {
          void loadDecision(true);
        }
      } catch (err) {
        if (controller.signal.aborted || discussionGenRef.current !== gen) {
          return;
        }
        const message = extractPrActionErrorMessage(err);
        if (getDaemonErrorCode(err) === 'github_repository_changed') {
          handleRepositoryChanged(message);
          return;
        }
        setDiscussionError(message);
      } finally {
        if (discussionGenRef.current === gen) {
          discussionInFlightRef.current = false;
          if (aliveRef.current) {
            setDiscussionLoading(false);
          }
        }
      }
    },
    [
      discussionSupported,
      decisionSupported,
      hasDiscussionFetcher,
      handleRepositoryChanged,
      resumeFilesAfterTargetConfirmed,
      activateConversationTarget,
      loadDecision,
    ],
  );

  const loadFiles = useCallback(
    async (refresh = false) => {
      if (filesRepositoryChangePausedRef.current) return;
      const gen = ++filesGenRef.current;
      filesHeadShaRef.current = null;
      activeFilesFetchGenRef.current = gen;
      const commitFilesState = (next: FilesLoadState) => {
        filesStateRef.current = next;
        setFilesState(next);
      };
      readyFilesGenRef.current = 0;
      setDiffHeadMismatch(false);
      commitFilesState({ kind: 'loading' });
      try {
        for (let attempt = 0; attempt <= 1; attempt += 1) {
          const forceRefresh = refresh || attempt > 0;
          const workspace = clientRef.current.workspaceByCwd(workspaceCwd);
          const res = forceRefresh
            ? await workspace.workspaceGitHubPullRequestFiles(
                prNumber,
                undefined,
                undefined,
                repo,
                true,
              )
            : await workspace.workspaceGitHubPullRequestFiles(
                prNumber,
                undefined,
                undefined,
                repo,
              );
          if (filesGenRef.current !== gen || !aliveRef.current) return;
          if (!res.available) {
            filesHeadShaRef.current = null;
            activeFilesHeadShaRef.current = '';
            clearPendingViewedMutations();
            commitFilesState({ kind: 'unavailable' });
            return;
          }
          const expectedHeadSha = decisionHeadShaRef.current;
          if (
            expectedHeadSha !== null &&
            Boolean(res.headSha) &&
            res.headSha !== expectedHeadSha
          ) {
            // Discard a files snapshot from a superseded head (for instance from
            // an overlapping shared read) and re-fetch once; never display stale
            // files as current.
            if (attempt < 1) {
              continue;
            }
            filesHeadShaRef.current = null;
            activeFilesHeadShaRef.current = '';
            clearPendingViewedMutations();
            commitFilesState({
              kind: 'error',
              cliUnavailable: false,
              headMismatch: true,
              detail: `${res.headSha.slice(0, 7)} ≠ ${expectedHeadSha.slice(0, 7)}`,
            });
            return;
          }
          const responseHead = res.headSha || '';
          const previousActiveHead = activeFilesHeadShaRef.current;
          if (
            previousActiveHead !== '' &&
            responseHead !== '' &&
            previousActiveHead !== responseHead
          ) {
            clearPendingViewedMutations();
          }
          activeFilesHeadShaRef.current = responseHead;
          filesHeadShaRef.current = res.headSha || null;
          let nextData = res;
          if (res.viewedStateStatus === 'unavailable') {
            const prior = lastKnownViewedByHeadRef.current;
            const sameNodeId =
              res.prNodeId === undefined ||
              prior?.prNodeId === undefined ||
              res.prNodeId === prior.prNodeId;
            if (
              prior !== null &&
              res.headSha !== '' &&
              prior.headSha === res.headSha &&
              sameNodeId
            ) {
              nextData = {
                ...res,
                ...(res.prNodeId === undefined && prior.prNodeId !== undefined
                  ? { prNodeId: prior.prNodeId }
                  : {}),
                files: res.files.map((file) => {
                  if (file.viewedState !== undefined) return file;
                  const preserved = prior.byPath.get(file.path);
                  return preserved !== undefined
                    ? { ...file, viewedState: preserved }
                    : file;
                }),
              };
            } else if (
              prior !== null &&
              res.headSha !== '' &&
              (prior.headSha !== res.headSha || !sameNodeId)
            ) {
              lastKnownViewedByHeadRef.current = null;
            }
          } else if (res.headSha !== '') {
            const byPath = new Map<
              string,
              DaemonGitHubPullRequestFileViewedState
            >();
            for (const file of res.files) {
              if (file.viewedState !== undefined) {
                byPath.set(file.path, file.viewedState);
              }
            }
            if (byPath.size > 0 || res.viewedStateStatus === 'available') {
              lastKnownViewedByHeadRef.current = {
                headSha: res.headSha,
                byPath,
                prNodeId: res.prNodeId,
              };
            }
          }
          const deferred = deferredViewedOutcomesRef.current;
          if (deferred.size > 0) {
            const prKey = viewedPrKeyRef.current;
            const applied: Array<{
              path: string;
              outcome: DeferredViewedOutcome;
            }> = [];
            let nextPrNodeId = nextData.prNodeId;
            const responsePrNodeId = nextData.prNodeId;
            const files = nextData.files.map((file) => {
              const outcome = deferred.get(file.path);
              if (
                !outcome ||
                outcome.prKey !== prKey ||
                outcome.headSha !== responseHead ||
                (outcome.expectedPrNodeId !== undefined &&
                  responsePrNodeId !== outcome.expectedPrNodeId)
              ) {
                return file;
              }
              applied.push({ path: file.path, outcome });
              if (outcome.prNodeId !== undefined) {
                nextPrNodeId = outcome.prNodeId;
              }
              if (outcome.state === undefined) {
                const { viewedState: _removed, ...rest } = file;
                return rest;
              }
              return { ...file, viewedState: outcome.state };
            });
            for (const [path, outcome] of Array.from(deferred.entries())) {
              if (outcome.prKey === prKey && outcome.headSha === responseHead) {
                deferred.delete(path);
              }
            }
            for (const entry of applied) {
              rememberConfirmedViewedState(
                responseHead,
                entry.path,
                entry.outcome.state,
                entry.outcome.prNodeId,
              );
            }
            nextData = {
              ...nextData,
              files,
              ...(nextPrNodeId !== undefined ? { prNodeId: nextPrNodeId } : {}),
            };
          }
          readyFilesGenRef.current = gen;
          setFilesEpoch((n) => n + 1);
          commitFilesState({ kind: 'ready', data: nextData });
          return;
        }
      } catch (err) {
        if (filesGenRef.current !== gen || !aliveRef.current) return;
        const code = getDaemonErrorCode(err);
        if (
          code === 'github_repository_changed' ||
          code === 'github_repository_unconfirmed'
        ) {
          handleRepositoryChanged(extractPrActionErrorMessage(err));
          return;
        }
        filesHeadShaRef.current = null;
        const cliUnavailable = code === 'github_cli_unavailable';
        commitFilesState({
          kind: 'error',
          cliUnavailable,
          detail: cliUnavailable ? null : daemonErrorMessage(err),
        });
      } finally {
        if (activeFilesFetchGenRef.current === gen) {
          activeFilesFetchGenRef.current = null;
        }
      }
    },
    [
      workspaceCwd,
      prNumber,
      repo,
      clearPendingViewedMutations,
      rememberConfirmedViewedState,
      handleRepositoryChanged,
    ],
  );

  const activeFileDiffFetcher = effectiveFileDiffSupported
    ? fetchFileDiff
    : undefined;

  useEffect(() => {
    setActiveSection(initialSection);
    setGuideMounted(initialSection === 'guide');
  }, [initialSection, navigationSeq, prNumber, workspaceCwd]);

  useEffect(() => {
    if (activeSection === 'guide') setGuideMounted(true);
  }, [activeSection]);

  useEffect(() => {
    if (initialFragment?.trim()) setActiveSection('summary');
  }, [initialFragment, navigationSeq]);

  useEffect(() => {
    filesGenRef.current += 1;
    filesRepositoryChangePausedRef.current = false;
    olderAbortRef.current?.abort();
    loadingOlderRef.current = false;
    setLoadingOlder(false);
    decisionHeadShaRef.current = null;
    filesHeadShaRef.current = null;
    readyFilesGenRef.current = 0;
    headMismatchLatchedRef.current = false;
    mismatchDecisionHeadRef.current = undefined;
    postedCommentsRef.current = [];
    discussionActionLedgerRef.current = createEmptyDiscussionActionLedger();
    setDecisionResponse(null);
    setDecisionError(null);
    discussionRef.current = null;
    setDiscussion(null);
    setDiscussionError(null);
    setDiffHeadMismatch(false);
    setFilesState({ kind: 'idle' });
    activeFilesHeadShaRef.current = '';
    activeFilesFetchGenRef.current = null;
    clearPendingViewedMutations();
    lastKnownViewedByHeadRef.current = null;
    filesStateRef.current = { kind: 'idle' };
    setManualRefreshEpoch(0);
    setPendingServerDiffRefresh(false);
    setFileFilterQuery('');
    setFeedback(null);
    setConfirmCloseOpen(false);
    setLabelsEditorOpen(false);
    setNewLabelInput('');
    setChecksOpen(false);
    setExpandedReportIds(new Set());
    void loadDecision(false);
    void loadDiscussion(false);
    return () => {
      decisionAbortRef.current?.abort();
      discussionAbortRef.current?.abort();
      olderAbortRef.current?.abort();
    };
  }, [loadDecision, loadDiscussion, clearPendingViewedMutations]);

  const handleToggleFileViewed = useCallback(
    async (file: DaemonGitHubPullRequestFile) => {
      if (!viewedFilesSupported) return;
      if (pendingViewedMutationsRef.current.has(file.path)) return;
      const prKey = viewedPrKeyRef.current;
      const currentState = filesStateRef.current;
      const headSha =
        currentState.kind === 'ready' ? currentState.data.headSha : '';
      const previousState = file.viewedState;
      const expectedPrNodeId =
        currentState.kind === 'ready' ? currentState.data.prNodeId : undefined;
      const nextViewed = previousState !== 'VIEWED';
      const optimisticState: DaemonGitHubPullRequestFileViewedState = nextViewed
        ? 'VIEWED'
        : 'UNVIEWED';
      const token = ++nextViewedMutationTokenRef.current;

      const applyFileStateOnly = (
        state: DaemonGitHubPullRequestFileViewedState | undefined,
        prNodeId?: string,
      ) => {
        setFilesState((prev) => {
          if (prev.kind !== 'ready') return prev;
          const updatedFiles = prev.data.files.map((item) => {
            if (item.path !== file.path) return item;
            if (state === undefined) {
              const { viewedState: _removed, ...rest } = item;
              return rest;
            }
            return { ...item, viewedState: state };
          });
          const next: FilesLoadState = {
            kind: 'ready',
            data: {
              ...prev.data,
              ...(prNodeId !== undefined ? { prNodeId } : {}),
              files: updatedFiles,
            },
          };
          filesStateRef.current = next;
          return next;
        });
      };

      const isActiveMutation = (): boolean => {
        if (!aliveRef.current) return false;
        if (viewedPrKeyRef.current !== prKey) return false;
        return (
          pendingViewedMutationsRef.current.get(file.path)?.token === token
        );
      };

      pendingViewedMutationsRef.current.set(file.path, {
        token,
        previousState,
        prKey,
        headSha,
        expectedPrNodeId,
      });
      setPendingViewedPaths(new Set(pendingViewedMutationsRef.current.keys()));
      applyFileStateOnly(optimisticState);

      try {
        const result = await setWorkspaceGitHubPrFileViewed(
          clientRef.current,
          workspaceCwd,
          prNumber,
          {
            path: file.path,
            viewed: nextViewed,
            ...(repo ? { repo } : {}),
            ...(expectedPrNodeId !== undefined ? { expectedPrNodeId } : {}),
          },
        );
        if (!isActiveMutation()) return;
        const latest = filesStateRef.current;
        const targetMatches = (responsePrNodeId?: string): boolean =>
          expectedPrNodeId === undefined ||
          responsePrNodeId === expectedPrNodeId;
        if (
          latest.kind === 'ready' &&
          activeFilesFetchGenRef.current === null &&
          (headSha === '' || latest.data.headSha === headSha) &&
          targetMatches(latest.data.prNodeId)
        ) {
          rememberConfirmedViewedState(
            headSha,
            file.path,
            result.viewedState,
            result.prNodeId,
          );
          applyFileStateOnly(result.viewedState, result.prNodeId);
        } else if (
          activeFilesFetchGenRef.current !== null ||
          latest.kind !== 'ready'
        ) {
          deferredViewedOutcomesRef.current.set(file.path, {
            prKey,
            headSha,
            expectedPrNodeId,
            state: result.viewedState,
            prNodeId: result.prNodeId,
          });
        }
      } catch (err) {
        if (!isActiveMutation()) return;
        const latest = filesStateRef.current;
        const targetMatches = (responsePrNodeId?: string): boolean =>
          expectedPrNodeId === undefined ||
          responsePrNodeId === expectedPrNodeId;
        if (
          latest.kind === 'ready' &&
          activeFilesFetchGenRef.current === null &&
          (headSha === '' || latest.data.headSha === headSha) &&
          targetMatches(latest.data.prNodeId)
        ) {
          applyFileStateOnly(previousState);
        } else if (
          activeFilesFetchGenRef.current !== null ||
          latest.kind !== 'ready'
        ) {
          deferredViewedOutcomesRef.current.set(file.path, {
            prKey,
            headSha,
            expectedPrNodeId,
            state: previousState,
          });
        }
        const code = getDaemonErrorCode(err);
        const status =
          typeof err === 'object' && err !== null && 'status' in err
            ? (err as { status?: unknown }).status
            : undefined;
        const detail = extractPrActionErrorMessage(err);
        setFeedback({
          kind: 'error',
          text:
            code === 'pr_action_forbidden' || status === 403
              ? t('prPanel.files.viewedForbidden')
              : detail || t('prPanel.files.viewedSyncFailed'),
        });
      } finally {
        const pending = pendingViewedMutationsRef.current.get(file.path);
        if (pending?.token === token) {
          pendingViewedMutationsRef.current.delete(file.path);
          if (aliveRef.current) {
            setPendingViewedPaths(
              new Set(pendingViewedMutationsRef.current.keys()),
            );
          }
        }
      }
    },
    [
      viewedFilesSupported,
      workspaceCwd,
      prNumber,
      repo,
      t,
      rememberConfirmedViewedState,
    ],
  );

  useEffect(() => {
    if (activeSection === 'changes' && filesState.kind === 'idle') {
      void loadFiles();
    }
  }, [activeSection, filesState.kind, loadFiles]);

  const handleLoadOlderComments = useCallback(() => {
    const fetcher = fetchDiscussionRef.current;
    if (
      !discussionSupported ||
      !fetcher ||
      !discussion?.commentsHasMore ||
      !discussion.commentsBeforeCursor ||
      loadingOlderRef.current
    ) {
      return;
    }
    olderAbortRef.current?.abort();
    const controller = new AbortController();
    olderAbortRef.current = controller;
    const gen = discussionGenRef.current;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    setDiscussionError(null);
    void fetcher({
      before: discussion.commentsBeforeCursor,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted || discussionGenRef.current !== gen) {
          return;
        }
        const fetchedTarget = normalizeGitHubPrUrl(res.discussion.url);
        const expectedTarget =
          conversationTargetRef.current ||
          normalizeGitHubPrUrl(discussionRef.current?.url);
        if (fetchedTarget !== expectedTarget) {
          handleRepositoryChanged();
          return;
        }
        const prev = discussionRef.current;
        const next = prev
          ? {
              ...prev,
              comments: mergeCommentsById(
                res.discussion.comments,
                prev.comments,
              ),
              commentsHasMore: res.discussion.commentsHasMore,
              commentsBeforeCursor: res.discussion.commentsBeforeCursor,
              commentsTotalCount:
                res.discussion.commentsTotalCount ?? prev.commentsTotalCount,
            }
          : res.discussion;
        discussionRef.current = next;
        setDiscussion(next);
      })
      .catch((err) => {
        if (controller.signal.aborted || discussionGenRef.current !== gen) {
          return;
        }
        const message = extractPrActionErrorMessage(err);
        if (getDaemonErrorCode(err) === 'github_repository_changed') {
          handleRepositoryChanged(message);
          return;
        }
        setDiscussionError(message);
      })
      .finally(() => {
        if (discussionGenRef.current === gen && aliveRef.current) {
          loadingOlderRef.current = false;
          setLoadingOlder(false);
        }
      });
  }, [discussionSupported, discussion, handleRepositoryChanged]);

  const deliverCommentSuccess = useCallback(
    (comment: PrPostedComment, postedAtSeq: number) => {
      if (!draftStore) return;
      draftStore.update(discussionIdentityKey, (state) => ({
        ...state,
        pendingCommentSuccesses: [
          ...(state.pendingCommentSuccesses ?? []),
          { comment, postedAtSeq },
        ],
      }));
    },
    [discussionIdentityKey, draftStore],
  );

  const deliverReplySuccess = useCallback(
    (threadId: string, comment: PrReviewThreadComment, postedAtSeq: number) => {
      if (!draftStore) return;
      draftStore.update(discussionIdentityKey, (state) => ({
        ...state,
        pendingReplySuccesses: [
          ...(state.pendingReplySuccesses ?? []),
          { threadId, comment, postedAtSeq },
        ],
      }));
    },
    [discussionIdentityKey, draftStore],
  );

  const deliverResolutionSuccess = useCallback(
    (
      thread: PrReviewThreadResolutionResult['thread'],
      updatedAtSeq: number,
    ) => {
      if (!draftStore) return;
      draftStore.update(discussionIdentityKey, (state) => ({
        ...state,
        pendingResolutionSuccesses: [
          ...(state.pendingResolutionSuccesses ?? []),
          { thread, updatedAtSeq },
        ],
      }));
    },
    [discussionIdentityKey, draftStore],
  );

  const deliverReactionSuccess = useCallback(
    (
      subjectId: string,
      reactionGroups: readonly PrReactionGroup[],
      updatedAtSeq: number,
    ) => {
      if (!draftStore) return;
      draftStore.update(discussionIdentityKey, (state) => ({
        ...state,
        pendingReactionSuccesses: [
          ...(state.pendingReactionSuccesses ?? []),
          { subjectId, reactionGroups, updatedAtSeq },
        ],
      }));
    },
    [discussionIdentityKey, draftStore],
  );

  const handleCreateComment = useCallback(
    async (body: string) => {
      if (!createComment) return;
      if (!canSubmitCommentRef.current || !actionRepo) {
        throw new Error(t('prPanel.discussion.composer.failed'));
      }
      const resetSeq = discussionResetSeqRef.current;
      const prKey = activePrKeyRef.current;
      const result = await createComment(body, actionRepo);
      // Acknowledge the original draft without appending to a reset timeline.
      if (discussionResetSeqRef.current !== resetSeq) return;
      const postedAtSeq = allocateDiscussionActionSeq();
      const appended: PrDiscussionComment = {
        ...result.comment,
        kind: 'issue_comment',
      };
      if (!aliveRef.current || activePrKeyRef.current !== prKey) {
        deliverCommentSuccess(result.comment, postedAtSeq);
        return;
      }
      postedCommentsRef.current = [
        ...postedCommentsRef.current.filter(
          (entry) => entry.comment.id !== appended.id,
        ),
        { comment: appended, postedAtSeq },
      ];
      const prev = discussionRef.current;
      if (prev) {
        const next: PrDiscussionData = {
          ...prev,
          comments: mergeCommentsById(prev.comments, [appended]),
          commentsTotalCount:
            prev.commentsTotalCount !== undefined
              ? prev.commentsTotalCount + 1
              : undefined,
        };
        discussionRef.current = next;
        setDiscussion(next);
      } else if (fetchDiscussionRef.current) {
        void loadDiscussion(true);
      }
    },
    [
      createComment,
      actionRepo,
      deliverCommentSuccess,
      discussionResetSeqRef,
      loadDiscussion,
      t,
    ],
  );

  const {
    handleReplyToReviewThread,
    handleSetReviewThreadResolution,
    handleToggleReaction,
    pendingReactionSubjectIds,
  } = usePrDiscussionActions({
    aliveRef,
    activePrKeyRef,
    discussionActionLedgerRef,
    discussionRef,
    fetchDiscussionRef,
    setDiscussion,
    loadDiscussion,
    loadDecision,
    replyToReviewThread,
    deliverReplySuccess,
    deliverResolutionSuccess,
    deliverReactionSuccess,
    setReviewThreadResolution,
    toggleReaction,
    actionRepo,
    draftStore,
    draftKey: discussionIdentityKey,
    formatErrorMessage: extractPrActionErrorMessage,
  });

  useEffect(() => {
    if (!draftStore) return;
    const applyPendingSuccesses = () => {
      const state = draftStore.get(discussionIdentityKey);
      const pendingReplies = state.pendingReplySuccesses ?? [];
      const pendingComments = state.pendingCommentSuccesses ?? [];
      const pendingResolutions = state.pendingResolutionSuccesses ?? [];
      const pendingReactions = state.pendingReactionSuccesses ?? [];
      if (
        pendingReplies.length === 0 &&
        pendingComments.length === 0 &&
        pendingResolutions.length === 0 &&
        pendingReactions.length === 0
      ) {
        return;
      }
      draftStore.update(discussionIdentityKey, (current) => {
        if (
          (current.pendingReplySuccesses?.length ?? 0) === 0 &&
          (current.pendingCommentSuccesses?.length ?? 0) === 0 &&
          (current.pendingResolutionSuccesses?.length ?? 0) === 0 &&
          (current.pendingReactionSuccesses?.length ?? 0) === 0
        ) {
          return current;
        }
        const next = { ...current };
        delete next.pendingReplySuccesses;
        delete next.pendingCommentSuccesses;
        delete next.pendingResolutionSuccesses;
        delete next.pendingReactionSuccesses;
        return next;
      });
      for (const entry of pendingReplies) {
        const ledger = discussionActionLedgerRef.current;
        ledger.threadReplies = [
          ...ledger.threadReplies.filter(
            (e) => e.comment.id !== entry.comment.id,
          ),
          {
            threadId: entry.threadId,
            comment: entry.comment,
            postedAtSeq: entry.postedAtSeq,
          },
        ];
        const prev = discussionRef.current;
        if (prev) {
          const next = applyReviewThreadReplyToDiscussion(
            prev,
            entry.threadId,
            entry.comment,
          );
          discussionRef.current = next;
          setDiscussion(next);
        } else if (
          fetchDiscussionRef.current &&
          !discussionInFlightRef.current
        ) {
          void loadDiscussion(true);
        }
      }
      for (const entry of pendingComments) {
        const appended: PrDiscussionComment = {
          ...entry.comment,
          kind: 'issue_comment',
        };
        postedCommentsRef.current = [
          ...postedCommentsRef.current.filter(
            (item) => item.comment.id !== appended.id,
          ),
          { comment: appended, postedAtSeq: entry.postedAtSeq },
        ];
        const prev = discussionRef.current;
        if (prev) {
          const alreadyPresent = prev.comments.some(
            (c) => c.id === appended.id,
          );
          const next: PrDiscussionData = {
            ...prev,
            comments: mergeCommentsById(prev.comments, [appended]),
            commentsTotalCount:
              !alreadyPresent && prev.commentsTotalCount !== undefined
                ? prev.commentsTotalCount + 1
                : prev.commentsTotalCount,
          };
          discussionRef.current = next;
          setDiscussion(next);
        } else if (
          fetchDiscussionRef.current &&
          !discussionInFlightRef.current
        ) {
          void loadDiscussion(true);
        }
      }
      for (const entry of pendingResolutions) {
        const ledger = discussionActionLedgerRef.current;
        ledger.threadResolutions = [
          ...ledger.threadResolutions.filter(
            (e) => e.thread.id !== entry.thread.id,
          ),
          { thread: entry.thread, updatedAtSeq: entry.updatedAtSeq },
        ];
        const prev = discussionRef.current;
        if (prev) {
          const next = applyReviewThreadResolutionToDiscussion(
            prev,
            entry.thread,
          );
          discussionRef.current = next;
          setDiscussion(next);
        }
        void loadDecision(true);
      }
      for (const entry of pendingReactions) {
        const ledger = discussionActionLedgerRef.current;
        ledger.reactions = [
          ...ledger.reactions.filter((e) => e.subjectId !== entry.subjectId),
          {
            subjectId: entry.subjectId,
            reactionGroups: [...entry.reactionGroups],
            updatedAtSeq: entry.updatedAtSeq,
          },
        ];
        const prev = discussionRef.current;
        if (prev) {
          const next = applyReactionGroupsToDiscussion(prev, entry.subjectId, [
            ...entry.reactionGroups,
          ]);
          discussionRef.current = next;
          setDiscussion(next);
        }
      }
    };
    applyPendingSuccesses();
    return draftStore.subscribe(discussionIdentityKey, applyPendingSuccesses);
  }, [
    discussionIdentityKey,
    draftStore,
    loadDecision,
    loadDiscussion,
    setDiscussion,
  ]);

  const handleRefreshAll = useCallback(() => {
    setManualRefreshEpoch((n) => n + 1);
    setPendingServerDiffRefresh(true);
    void loadDecision(true);
    void loadDiscussion(true);
    if (activeSection === 'guide') {
      setGuideRefreshSeq((n) => n + 1);
    }
    // Resolving a known mismatch must revalidate files even on Summary: when
    // the branch returns to the same decision head, neither release condition
    // can otherwise become true and submission would stay blocked forever.
    if (activeSection === 'changes' || headMismatchLatchedRef.current) {
      void loadFiles(true);
    } else if (
      filesState.kind !== 'idle' &&
      !filesRepositoryChangePausedRef.current
    ) {
      filesGenRef.current += 1;
      filesHeadShaRef.current = null;
      activeFilesFetchGenRef.current = null;
      filesStateRef.current = { kind: 'idle' };
      readyFilesGenRef.current = 0;
      setDiffHeadMismatch(false);
      setFilesState({ kind: 'idle' });
    }
  }, [activeSection, filesState.kind, loadDecision, loadDiscussion, loadFiles]);

  const handleRetryDecision = useCallback(() => {
    void loadDecision(false);
    if (discussionSupported && fetchDiscussionRef.current) {
      void loadDiscussion(true);
    }
  }, [discussionSupported, loadDecision, loadDiscussion]);

  const handleDiffHeadMismatch = useCallback(() => {
    if (
      readyFilesGenRef.current === 0 ||
      filesGenRef.current !== readyFilesGenRef.current
    ) {
      return;
    }
    headMismatchLatchedRef.current = true;
    if (
      mismatchDecisionHeadRef.current === undefined ||
      (mismatchDecisionHeadRef.current === null &&
        decisionHeadShaRef.current !== null)
    ) {
      mismatchDecisionHeadRef.current = decisionHeadShaRef.current;
    }
    setDiffHeadMismatch(true);
  }, []);

  const canSubmitComment =
    Boolean(actionRepo) &&
    decisionError === null &&
    (!decisionSupported ||
      (decision !== undefined &&
        !decisionLoading &&
        !refreshing &&
        sameGitHubPullRequestUrl(decision.url, discussion?.url)));
  canSubmitCommentRef.current = canSubmitComment;
  const canShowCommentComposer =
    decisionError === null &&
    !(refreshing && decision !== undefined) &&
    (decision !== undefined || discussion !== undefined);
  const safePrUrl = isSafeHttpUrl(effectivePrUrl) ? effectivePrUrl : undefined;
  const effectiveTitle =
    decision?.title || discussion?.title || initialTitle || `#${prNumber}`;
  const effectiveState = decision?.state ?? 'open';
  const effectiveAuthor = decision?.author || discussion?.author || '';

  const dialogPr = useMemo<DaemonSessionPrInfo | null>(
    () =>
      decision
        ? {
            number: decision.number,
            url: effectivePrUrl,
            state: decision.state === 'draft' ? 'open' : decision.state,
            headRefName: decision.headRefName ?? '',
            baseRefName: decision.baseRefName,
          }
        : null,
    [effectivePrUrl, decision],
  );
  const defaultBranch = decision?.defaultBranch ?? retargetDefaultBranch;
  const rawStackContext = useMemo(
    () =>
      dialogPr
        ? deriveSessionPrStackRetargetContextForPr(catalogSessions, {
            number: dialogPr.number,
            url: dialogPr.url,
            headRefName: dialogPr.headRefName,
            baseRefName: dialogPr.baseRefName,
            state: dialogPr.state,
          })
        : undefined,
    [catalogSessions, dialogPr],
  );
  const probeStackContext = useMemo(
    () =>
      dialogPr
        ? deriveSessionPrStackRetargetContextForPr(
            catalogSessions,
            {
              number: dialogPr.number,
              url: dialogPr.url,
              headRefName: dialogPr.headRefName,
              baseRefName: dialogPr.baseRefName,
              state: dialogPr.state,
            },
            { defaultBranch: STACK_DEFAULT_BRANCH_PREFETCH_SENTINEL },
          )
        : undefined,
    [dialogPr, catalogSessions],
  );
  const stackContext = useMemo(() => {
    if (!dialogPr) return undefined;
    if (defaultBranch) {
      return deriveSessionPrStackRetargetContextForPr(
        catalogSessions,
        {
          number: dialogPr.number,
          url: dialogPr.url,
          headRefName: dialogPr.headRefName,
          baseRefName: dialogPr.baseRefName,
          state: dialogPr.state,
        },
        { defaultBranch },
      );
    }
    if (retargetSupported) return undefined;
    if (!rawStackContext?.needsRetargetAfterUpstreamMerge) {
      return rawStackContext;
    }
    return {
      ...rawStackContext,
      isStackedTarget: rawStackContext.targetsOpenUpstreamPr,
      needsRetargetAfterUpstreamMerge: false,
      recommendedBaseBranch: undefined,
      syncFollowUpPrompt: undefined,
    };
  }, [
    catalogSessions,
    defaultBranch,
    dialogPr,
    rawStackContext,
    retargetSupported,
  ]);

  const handleAfterMutation = useCallback(
    (resultText?: string, kind: 'success' | 'error' = 'success') => {
      if (resultText) setFeedback({ kind, text: resultText });
      setConfirmCloseOpen(false);
      void loadDecision(true);
      if (discussionSupported && fetchDiscussionRef.current) {
        void loadDiscussion(true);
      }
    },
    [discussionSupported, loadDecision, loadDiscussion],
  );

  // Reads follow the checkout. Actions belong to the PR the user is viewing.
  const selector = useMemo(
    () => (actionRepo ? { repo: actionRepo } : {}),
    [actionRepo],
  );
  const mergeHandlers = useMemo<SessionPrMergeHandlers>(
    () => ({
      getMergeInfo: () =>
        getWorkspaceGitHubPrMergeInfo(client, workspaceCwd, prNumber, selector),
      merge: (_p, opts) => {
        actionExpectedHeadRef.current = opts.expectedHeadSha;
        return mergeWorkspaceGitHubPr(
          client,
          workspaceCwd,
          prNumber,
          opts,
          selector,
        );
      },
      enableAutoMerge: (_p, opts) => {
        actionExpectedHeadRef.current = opts.expectedHeadSha;
        return enableWorkspaceGitHubPrAutoMerge(
          client,
          workspaceCwd,
          prNumber,
          opts,
          selector,
        );
      },
      disableAutoMerge: () =>
        disableWorkspaceGitHubPrAutoMerge(
          client,
          workspaceCwd,
          prNumber,
          selector,
        ),
    }),
    [client, workspaceCwd, prNumber, selector],
  );

  const dismissHandlers = useMemo<
    Pick<
      Required<SessionPrActionHandlers>,
      'listBlockingReviews' | 'dismissReview'
    >
  >(
    () => ({
      listBlockingReviews: () =>
        listWorkspaceGitHubPrBlockingReviews(
          client,
          workspaceCwd,
          prNumber,
          selector,
        ),
      dismissReview: (_p, reviewId, message) => {
        actionExpectedHeadRef.current = decisionHeadShaRef.current;
        return dismissWorkspaceGitHubPrReview(
          client,
          workspaceCwd,
          prNumber,
          reviewId,
          { message },
          selector,
        );
      },
    }),
    [client, workspaceCwd, prNumber, selector],
  );

  const retargetHandlers = useMemo<SessionPrRetargetHandlers>(
    () => ({
      getRetargetInfo: () =>
        getWorkspaceGitHubPrRetargetInfo(
          client,
          workspaceCwd,
          prNumber,
          selector,
        ),
      retarget: (_p, options) =>
        retargetWorkspaceGitHubPr(
          client,
          workspaceCwd,
          prNumber,
          options,
          selector,
        ),
    }),
    [client, workspaceCwd, prNumber, selector],
  );

  const needsStackDefault = hasStackRelationship(probeStackContext);
  const dialogDefaultBranchKey = dialogPr
    ? `${workspaceCwd}:${dialogPr.number}:${dialogPr.url}`
    : undefined;
  useEffect(() => {
    setRetargetDefaultBranch(undefined);
    retargetDefaultBranchKeyRef.current = undefined;
  }, [dialogDefaultBranchKey]);
  useEffect(() => {
    if (
      !retargetSupported ||
      !dialogPr ||
      !dialogDefaultBranchKey ||
      decision?.defaultBranch ||
      retargetDefaultBranch ||
      !needsStackDefault ||
      retargetDefaultBranchKeyRef.current === dialogDefaultBranchKey
    ) {
      return;
    }
    retargetDefaultBranchKeyRef.current = dialogDefaultBranchKey;
    let cancelled = false;
    void Promise.resolve(retargetHandlers.getRetargetInfo(dialogPr))
      .then((info) => {
        if (cancelled) return;
        const branch = info?.defaultBranch?.trim();
        if (branch) setRetargetDefaultBranch(branch);
      })
      .catch(() => {
        if (retargetDefaultBranchKeyRef.current === dialogDefaultBranchKey) {
          retargetDefaultBranchKeyRef.current = undefined;
        }
      });
    return () => {
      cancelled = true;
      if (retargetDefaultBranchKeyRef.current === dialogDefaultBranchKey) {
        retargetDefaultBranchKeyRef.current = undefined;
      }
    };
  }, [
    decision?.defaultBranch,
    dialogDefaultBranchKey,
    dialogPr,
    retargetDefaultBranch,
    retargetHandlers,
    retargetSupported,
    needsStackDefault,
  ]);

  const runDirectAction = async (
    actionKey: string,
    fn: () => Promise<string | { text: string; kind: 'success' | 'error' }>,
  ) => {
    if (busyAction !== null) return;
    setBusyAction(actionKey);
    setFeedback(null);
    try {
      const result = await fn();
      if (typeof result === 'string') handleAfterMutation(result);
      else handleAfterMutation(result.text, result.kind);
    } catch (err) {
      setFeedback({
        kind: 'error',
        text:
          extractPrActionErrorMessage(err) || t('prDecision.actions.failed'),
      });
    } finally {
      if (aliveRef.current) setBusyAction(null);
    }
  };

  const runStateAction = (action: 'ready' | 'draft' | 'close' | 'reopen') =>
    void runDirectAction(`state:${action}`, async () => {
      await changeWorkspaceGitHubPrState(
        client,
        workspaceCwd,
        prNumber,
        { action },
        selector,
      );
      return t('prDecision.actions.stateUpdated');
    });

  const handleUpdateBranch = () => {
    if (!decision?.headSha) return;
    const expectedHeadSha = decision.headSha;
    void runDirectAction('update-branch', async () => {
      await updateWorkspaceGitHubPrBranch(
        client,
        workspaceCwd,
        prNumber,
        { expectedHeadSha },
        selector,
      );
      syncPrHandledInEventInbox(false, expectedHeadSha);
      return t('prDecision.actions.branchUpdated');
    });
  };

  const handleUpdateLabels = (
    key: string,
    payload: { add?: string[]; remove?: string[] },
    onDone?: () => void,
  ) =>
    void runDirectAction(key, async () => {
      await updateWorkspaceGitHubPrLabels(
        client,
        workspaceCwd,
        prNumber,
        payload,
        selector,
      );
      onDone?.();
      return t('prDecision.actions.labelsUpdated');
    });

  const sortedChecks = useMemo(
    () =>
      decision
        ? [...decision.checks.items].sort(
            (a, b) =>
              CHECK_RANKS[a.status] - CHECK_RANKS[b.status] ||
              a.name.localeCompare(b.name),
          )
        : [],
    [decision],
  );

  const rerunnableFailedRunIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of decision?.checks.items ?? []) {
      if (
        item.status === 'failing' &&
        item.isRerunnableActionsRun &&
        item.runId
      ) {
        ids.add(item.runId);
      }
    }
    return Array.from(ids);
  }, [decision]);

  const handleRerunFailedCi = () => {
    if (!decision?.headSha) return;
    const expectedHeadSha = decision.headSha;
    const runIds = rerunnableFailedRunIds.slice(0, 10);
    const extra = rerunnableFailedRunIds.length - runIds.length;
    const extraMsg =
      extra > 0
        ? ` ${t('prDecision.actions.rerunMoreNotQueued', { count: extra })}`
        : '';
    void runDirectAction('rerun-ci', async () => {
      const res = await rerunWorkspaceGitHubPrFailedChecks(
        client,
        workspaceCwd,
        prNumber,
        { expectedHeadSha, runIds },
        selector,
      );
      if (res.failedRuns.length > 0) {
        const queued =
          res.rerunRunIds.length > 0
            ? ` ${t('prDecision.actions.rerunQueued', { count: res.rerunRunIds.length })}`
            : '';
        const detail = res.failedRuns[0]?.message
          ? ` ${res.failedRuns[0].message}`
          : '';
        return {
          kind: 'error' as const,
          text: `${t('prDecision.actions.rerunFailed', { count: res.failedRuns.length })}${queued}${extraMsg}${detail}`,
        };
      }
      if (res.rerunRunIds.length === 0) {
        return {
          kind: 'error' as const,
          text: t('prDecision.actions.rerunFailed', {
            count: res.skippedRunIds.length || 1,
          }),
        };
      }
      syncPrHandledInEventInbox(false, expectedHeadSha);
      return `${t('prDecision.actions.rerunQueued', { count: res.rerunRunIds.length })}${extraMsg}`;
    });
  };

  const handleCopyPrLink = () => {
    if (!safePrUrl) return;
    void writeClipboardText(safePrUrl)
      .then(() => flashLinkCopied())
      .catch(() =>
        setFeedback({ kind: 'error', text: t('prPanel.actions.copyFailed') }),
      );
  };

  const decisionHeadSha = decision?.headSha;
  const knownFilesHeadMismatch =
    diffHeadMismatch ||
    (filesState.kind === 'error' && filesState.headMismatch === true) ||
    (filesState.kind === 'ready' &&
      decisionHeadSha !== undefined &&
      Boolean(filesState.data.headSha) &&
      filesState.data.headSha !== decisionHeadSha);

  // A reload flips the files state to loading/idle, which would otherwise clear
  // the mismatch and re-enable writes against the old head. Latch it until the
  // reload actually resolves: either files agree with the decision head, or the
  // decision itself moved to a new head (then the dialogs demand confirmation).
  // A pending or failed reload leaves the decision head unchanged, so the block
  // holds. Files stay lazily unloaded on Summary, so agreement is not required.
  const filesAgreeWithDecision =
    !refreshing &&
    decisionError === null &&
    filesState.kind === 'ready' &&
    decisionHeadSha !== undefined &&
    Boolean(filesState.data.headSha) &&
    filesState.data.headSha === decisionHeadSha;
  if (knownFilesHeadMismatch) {
    headMismatchLatchedRef.current = true;
    if (
      mismatchDecisionHeadRef.current === undefined ||
      (mismatchDecisionHeadRef.current === null &&
        decisionHeadSha !== undefined)
    ) {
      mismatchDecisionHeadRef.current = decisionHeadSha ?? null;
    }
  } else if (
    filesAgreeWithDecision ||
    (decisionHeadSha !== undefined &&
      mismatchDecisionHeadRef.current != null &&
      decisionHeadSha !== mismatchDecisionHeadRef.current)
  ) {
    headMismatchLatchedRef.current = false;
    mismatchDecisionHeadRef.current = undefined;
  }
  const effectiveHeadMismatch =
    knownFilesHeadMismatch || headMismatchLatchedRef.current;

  const perms = computeActionFlags(
    actionRepo &&
      decisionError === null &&
      !decisionLoading &&
      !refreshing &&
      decision !== undefined &&
      normalizeGitHubPrUrl(decision.url) === conversationTarget
      ? decision
      : undefined,
    actionsSupported,
    retargetSupported,
    rerunnableFailedRunIds.length,
    effectiveHeadMismatch,
  );
  const diffAdditions =
    decision?.additions ??
    (filesState.kind === 'ready' && !knownFilesHeadMismatch
      ? filesState.data.additions
      : undefined);
  const diffDeletions =
    decision?.deletions ??
    (filesState.kind === 'ready' && !knownFilesHeadMismatch
      ? filesState.data.deletions
      : undefined);

  const updatedIso = decision?.updatedAt ?? discussion?.updatedAt;
  const updatedSec = updatedIso ? Date.parse(updatedIso) / 1000 : NaN;
  const updatedLabel = Number.isFinite(updatedSec)
    ? timeAgo(updatedSec, effectiveNow, language)
    : '';
  const effectiveGateStatus = decision
    ? decision.mergeable === 'conflicting'
      ? 'dirty'
      : (decision.mergeStateStatus ?? (decision.isDraft ? 'draft' : 'unknown'))
    : 'unknown';

  const checksCompactLabel = useMemo(() => {
    if (!decision || decision.checks.totalCount === 0) {
      return t('githubPrDetail.checks.none');
    }
    const { failingCount, pendingCount, passingCount } = decision.checks;
    return (
      [
        failingCount > 0
          ? t('prPanel.checks.failingCount', { failing: failingCount })
          : '',
        pendingCount > 0
          ? t('prPanel.checks.pendingCount', { pending: pendingCount })
          : '',
        passingCount > 0
          ? t('prPanel.checks.passingOnly', { passing: passingCount })
          : '',
      ]
        .filter(Boolean)
        .join(' · ') || t('githubPrDetail.checks.none')
    );
  }, [decision, t]);

  const automationReports = decisionResponse?.automationReports ?? [];
  const automationReportWarnings =
    decisionResponse?.automationReportWarnings ?? [];
  const showReportsBlock =
    automationReports.length > 0 ||
    automationReportWarnings.length > 0 ||
    Boolean(decisionResponse?.automationReportsError);

  const handleDiscussionAddToChat = useMemo(() => {
    if (!onAddToChatText) return undefined;
    const fmt = formatDiscussionAddToChat ?? defaultFormatDiscussionAddToChat;
    return (payload: PrDiscussionAddToChatPayload) =>
      onAddToChatText(fmt(prNumber, payload));
  }, [formatDiscussionAddToChat, onAddToChatText, prNumber]);

  const toggleReportExpanded = useCallback((id: string) => {
    setExpandedReportIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleOpenGuideFile = useCallback((filePath: string) => {
    setFileFilterQuery(filePath);
    setActiveSection('changes');
  }, []);

  return (
    <div className={styles.panel} data-testid="pr-panel-view">
      <div className={styles.toolbar} data-testid="pr-panel-toolbar">
        <div
          className={styles.segmented}
          role="tablist"
          aria-label={t('prPanel.tabs.ariaLabel')}
        >
          <button
            ref={summaryTabRef}
            type="button"
            role="tab"
            aria-selected={activeSection === 'summary'}
            className={`${styles.segmentBtn} ${activeSection === 'summary' ? styles.segmentBtnActive : ''}`}
            data-testid="pr-panel-tab-summary"
            onClick={() => setActiveSection('summary')}
          >
            {t('prPanel.tabs.summary')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSection === 'guide'}
            className={`${styles.segmentBtn} ${activeSection === 'guide' ? styles.segmentBtnActive : ''}`}
            data-testid="pr-panel-tab-guide"
            onClick={() => setActiveSection('guide')}
          >
            {t('prPanel.tabs.guide')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSection === 'changes'}
            className={`${styles.segmentBtn} ${activeSection === 'changes' ? styles.segmentBtnActive : ''}`}
            data-testid="pr-panel-tab-changes"
            onClick={() => setActiveSection('changes')}
          >
            {t('prPanel.tabs.changes')}
            {diffAdditions !== undefined && diffDeletions !== undefined && (
              <span
                className={styles.diffBadge}
                data-testid="pr-panel-changes-diff-badge"
              >
                <span className={styles.statAdded}>+{diffAdditions}</span>
                <span className={styles.statDeleted}>−{diffDeletions}</span>
              </span>
            )}
          </button>
        </div>

        <div className={styles.toolbarActions}>
          <button
            type="button"
            className={styles.iconBtn}
            disabled={refreshing}
            aria-busy={refreshing || undefined}
            aria-label={t('prDecision.refresh')}
            title={t('prDecision.refresh')}
            data-testid="pr-panel-refresh"
            onClick={handleRefreshAll}
          >
            <RefreshCwIcon
              size={14}
              className={refreshing ? styles.spinIcon : undefined}
              aria-hidden="true"
            />
          </button>

          {safePrUrl && (
            <button
              type="button"
              className={`${styles.iconBtn} ${linkCopied ? styles.iconCopied : ''}`}
              aria-label={t(
                linkCopied
                  ? 'prPanel.actions.linkCopied'
                  : 'prPanel.actions.copyLink',
              )}
              title={t(
                linkCopied
                  ? 'prPanel.actions.linkCopied'
                  : 'prPanel.actions.copyLink',
              )}
              data-testid="pr-panel-copy-link"
              onClick={handleCopyPrLink}
            >
              {linkCopied ? (
                <CheckIcon size={14} aria-hidden="true" />
              ) : (
                <Link2Icon size={14} aria-hidden="true" />
              )}
            </button>
          )}

          <SafeExternalLink
            href={safePrUrl}
            className={styles.iconLink}
            ariaLabel={t('githubPrDetail.openOnGitHub')}
            title={t('githubPrDetail.openOnGitHub')}
            testId="pr-panel-open-github"
          >
            <ExternalLinkIcon size={14} aria-hidden="true" />
          </SafeExternalLink>

          {perms.canSubmitReview && (
            <button
              type="button"
              className={`${styles.compactBtn} ${styles.primaryBtn}`}
              disabled={busyAction !== null}
              data-testid="pr-panel-review-btn"
              onClick={() => setReviewDialogOpen(true)}
            >
              <CheckCircle2Icon size={13} aria-hidden="true" />
              {t('prDecision.actions.review')}
            </button>
          )}

          {perms.canMerge && (
            <button
              type="button"
              className={`${styles.compactBtn} ${styles.primaryBtn}`}
              disabled={busyAction !== null}
              data-testid="pr-panel-merge-btn"
              onClick={() => setMergeDialogOpen(true)}
            >
              <GitMergeIcon size={13} aria-hidden="true" />
              {t('prDecision.actions.merge')}
            </button>
          )}

          {!perms.canMerge && perms.canMarkReadyPrimary && (
            <button
              type="button"
              className={`${styles.compactBtn} ${styles.primaryBtn}`}
              disabled={busyAction !== null}
              data-testid="pr-panel-mark-ready-btn"
              onClick={() => runStateAction('ready')}
            >
              <GitPullRequestIcon size={13} aria-hidden="true" />
              {t('prDecision.actions.markReady')}
            </button>
          )}

          {perms.hasOverflowActions && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className={styles.iconBtn}
                  disabled={busyAction !== null}
                  aria-label={t('prPanel.actions.moreActions')}
                  title={t('prPanel.actions.moreActions')}
                  data-testid="pr-panel-overflow-trigger"
                >
                  <MoreHorizontalIcon size={15} aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className={styles.overflowMenu}>
                {perms.canDismiss && (
                  <DropdownMenuItem
                    data-testid="pr-panel-menu-dismiss"
                    onSelect={() => setDismissDialogOpen(true)}
                  >
                    <ShieldCheckIcon size={14} aria-hidden="true" />
                    {t('prDecision.actions.dismiss')}
                  </DropdownMenuItem>
                )}
                {perms.canUpdateBranch && (
                  <DropdownMenuItem
                    data-testid="pr-panel-menu-update-branch"
                    onSelect={handleUpdateBranch}
                  >
                    <GitBranchIcon size={14} aria-hidden="true" />
                    {t('prDecision.actions.updateBranch')}
                  </DropdownMenuItem>
                )}
                {perms.canRetarget && (
                  <DropdownMenuItem
                    data-testid="pr-panel-menu-retarget"
                    onSelect={() => setRetargetDialogOpen(true)}
                  >
                    <GitBranchIcon size={14} aria-hidden="true" />
                    {t('prDecision.actions.changeBase')}
                  </DropdownMenuItem>
                )}
                {perms.canRerunCi && (
                  <DropdownMenuItem
                    data-testid="pr-panel-menu-rerun-ci"
                    onSelect={handleRerunFailedCi}
                  >
                    <RotateCwIcon size={14} aria-hidden="true" />
                    {t('prDecision.actions.rerunCi')}
                  </DropdownMenuItem>
                )}
                {perms.canEditLabels && (
                  <DropdownMenuItem
                    data-testid="pr-panel-menu-edit-labels"
                    onSelect={() => {
                      setActiveSection('summary');
                      setLabelsEditorOpen((v) => !v);
                    }}
                  >
                    <TagIcon size={14} aria-hidden="true" />
                    {t('prPanel.actions.editLabels')}
                  </DropdownMenuItem>
                )}
                {perms.canConvertToDraft && (
                  <DropdownMenuItem
                    data-testid="pr-panel-menu-convert-draft"
                    onSelect={() => runStateAction('draft')}
                  >
                    <GitPullRequestDraftIcon size={14} aria-hidden="true" />
                    {t('prDecision.actions.convertDraft')}
                  </DropdownMenuItem>
                )}
                {perms.canReopenPr && (
                  <DropdownMenuItem
                    data-testid="pr-panel-menu-reopen"
                    onSelect={() => runStateAction('reopen')}
                  >
                    <GitPullRequestIcon size={14} aria-hidden="true" />
                    {t('prDecision.actions.reopenPr')}
                  </DropdownMenuItem>
                )}
                {perms.canClosePr && (
                  <>
                    {(perms.canDismiss ||
                      perms.canUpdateBranch ||
                      perms.canRetarget ||
                      perms.canRerunCi ||
                      perms.canEditLabels ||
                      perms.canConvertToDraft ||
                      perms.canReopenPr) && <DropdownMenuSeparator />}
                    <DropdownMenuItem
                      variant="destructive"
                      data-testid="pr-panel-menu-close-pr"
                      onSelect={() => setConfirmCloseOpen(true)}
                    >
                      <GitPullRequestClosedIcon size={14} aria-hidden="true" />
                      {t('prDecision.actions.closePr')}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      <div className={styles.scrollBody}>
        {confirmCloseOpen && perms.canClosePr && (
          <div
            className={styles.confirmBar}
            role="alert"
            data-testid="pr-panel-close-confirm-bar"
          >
            <span>
              {t('prPanel.actions.closePrConfirmPrompt', { number: prNumber })}
            </span>
            <div className={styles.confirmActions}>
              <button
                type="button"
                className={`${styles.compactBtn} ${styles.dangerBtn}`}
                disabled={busyAction !== null}
                data-testid="pr-panel-close-confirm-btn"
                onClick={() => runStateAction('close')}
              >
                {t('prDecision.actions.confirmClosePr')}
              </button>
              <button
                type="button"
                className={styles.compactBtn}
                disabled={busyAction !== null}
                data-testid="pr-panel-close-cancel-btn"
                onClick={() => setConfirmCloseOpen(false)}
              >
                {t('prDecision.actions.cancel')}
              </button>
            </div>
          </div>
        )}

        {feedback && (
          <div
            role={feedback.kind === 'error' ? 'alert' : 'status'}
            className={`${styles.feedbackBanner} ${feedback.kind === 'error' ? styles.feedbackError : styles.feedbackSuccess}`}
            data-testid="pr-panel-feedback"
          >
            <span className={styles.feedbackContent}>
              {feedback.kind === 'error' ? (
                <AlertCircleIcon size={14} aria-hidden="true" />
              ) : (
                <CheckCircle2Icon size={14} aria-hidden="true" />
              )}
              <span>{feedback.text}</span>
            </span>
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={t('prDecision.actions.cancel')}
              onClick={() => setFeedback(null)}
            >
              <XIcon size={13} aria-hidden="true" />
            </button>
          </div>
        )}

        {decisionError && decision && (
          <div
            role="alert"
            className={`${styles.feedbackBanner} ${styles.feedbackError}`}
            data-testid="pr-panel-refresh-error"
          >
            <span className={styles.feedbackContent}>
              <AlertCircleIcon size={14} aria-hidden="true" />
              <span>
                {t('prDecision.error')} {decisionError}
              </span>
            </span>
            <button
              type="button"
              className={styles.compactBtn}
              onClick={() => void loadDecision(true)}
            >
              <RefreshCwIcon size={13} aria-hidden="true" />
              {t('prDecision.retry')}
            </button>
          </div>
        )}

        {activeSection === 'summary' && (
          <>
            <header
              className={styles.headerBlock}
              data-testid="pr-panel-header"
            >
              <div className={styles.numberRow}>
                <span className={styles.prNumber}>#{prNumber}</span>
                {decision &&
                  renderStateBadge(effectiveState, decision.isDraft, t)}
                {repo && <span className={styles.repoLabel}>{repo}</span>}
                {safePrUrl && (
                  <AutofixPrActionButton
                    prNumber={prNumber}
                    prUrl={safePrUrl}
                    prState={effectiveState}
                    workspaceCwd={workspaceCwd}
                    prominent={
                      decision?.checks.overall === 'failing' ||
                      decision?.reviewDecision === 'changes_requested'
                    }
                    compact
                    onStarted={() =>
                      syncPrHandledInEventInbox(false, decisionHeadSha)
                    }
                  />
                )}
              </div>

              <h3 className={styles.title} data-testid="pr-panel-title">
                {effectiveTitle}
              </h3>

              <div className={styles.metaRow} data-testid="pr-panel-meta">
                {decision?.headRefName && (
                  <span className={styles.branchFlow}>
                    <code className={styles.monoCode}>
                      {decision.headRefName}
                    </code>
                    {decision.baseRefName && (
                      <>
                        <ArrowRightIcon size={12} aria-hidden="true" />
                        <code className={styles.monoCode}>
                          {decision.baseRefName}
                        </code>
                      </>
                    )}
                  </span>
                )}
                {effectiveAuthor && <span>@{effectiveAuthor}</span>}
                {updatedLabel && <span>{updatedLabel}</span>}
                {decision?.headSha && (
                  <code className={styles.monoCode}>
                    {decision.headSha.slice(0, 7)}
                  </code>
                )}
                {decision?.isCrossRepository && (
                  <span className={`${styles.pill} ${styles.pillNeutral}`}>
                    {t('prDecision.forkBadge')}
                  </span>
                )}
                {decision && decision.viewerPermission !== 'unknown' && (
                  <span
                    className={`${styles.pill} ${perms.canWrite ? styles.pillInfo : styles.pillNeutral}`}
                    data-testid="pr-panel-permission"
                  >
                    <ShieldCheckIcon size={12} aria-hidden="true" />
                    {t(`prDecision.permission.${decision.viewerPermission}`)}
                  </span>
                )}
              </div>
            </header>

            {!decisionSupported && (
              <div
                className={styles.sectionBox}
                data-testid="pr-panel-decision-unsupported"
              >
                <span className={styles.sectionMeta}>
                  {t('prPanel.decisionUnsupported')}
                </span>
              </div>
            )}

            {decisionSupported && decisionLoading && !decision && (
              <div
                className={styles.sectionBox}
                aria-busy="true"
                data-testid="pr-panel-decision-loading"
              >
                <span className={styles.sectionMeta}>
                  {t('prDecision.loading')}
                </span>
              </div>
            )}

            {decisionSupported && decisionError && !decision && (
              <div
                className={styles.sectionBox}
                role="alert"
                data-testid="pr-panel-decision-error"
              >
                <span>{t('prDecision.error')}</span>
                <span className={styles.sectionMeta}>{decisionError}</span>
                <div>
                  <button
                    type="button"
                    className={styles.compactBtn}
                    data-testid="pr-panel-decision-retry"
                    onClick={handleRetryDecision}
                  >
                    <RefreshCwIcon size={13} aria-hidden="true" />
                    {t('prDecision.retry')}
                  </button>
                </div>
              </div>
            )}

            {decision && (
              <>
                <div
                  className={styles.statusStrip}
                  data-testid="pr-panel-status-strip"
                >
                  {perms.isOpenOrDraft && (
                    <span
                      className={`${styles.pill} ${mergeGatePillClass(decision.mergeStateStatus, decision.mergeable)}`}
                      data-testid="pr-panel-merge-gate"
                    >
                      <GitMergeIcon size={12} aria-hidden="true" />
                      {t(`prDecision.mergeGate.${effectiveGateStatus}`)}
                    </span>
                  )}

                  {decision.autoMergeRequest && (
                    <span className={`${styles.pill} ${styles.pillInfo}`}>
                      <ClockIcon size={12} aria-hidden="true" />
                      {t('prDecision.autoMergeOn')}
                    </span>
                  )}

                  {decision.approvedBy.length > 0 && (
                    <span
                      className={`${styles.pill} ${styles.pillSuccess}`}
                      data-testid="pr-panel-approved-by"
                    >
                      <CheckCircle2Icon size={12} aria-hidden="true" />
                      {t('prDecision.approvedBy', {
                        logins: `${decision.approvedBy.map((u) => `@${u}`).join(', ')}${decision.approvedByTruncated ? ', …' : ''}`,
                      })}
                    </span>
                  )}

                  {decision.blockingReviews.length > 0 && (
                    <span
                      className={`${styles.pill} ${styles.pillDanger}`}
                      data-testid="pr-panel-blocking-reviews"
                    >
                      <XCircleIcon size={12} aria-hidden="true" />
                      {t('prDecision.blockingReviewsCount', {
                        count: `${decision.blockingReviews.length}${decision.blockingReviewsTruncated ? '+' : ''}`,
                      })}
                    </span>
                  )}

                  {(decision.unresolvedReviewThreads > 0 ||
                    decision.unresolvedReviewThreadsTruncated) && (
                    <span
                      className={`${styles.pill} ${styles.pillWarning}`}
                      data-testid="pr-panel-unresolved-threads"
                    >
                      <MessageSquareIcon size={12} aria-hidden="true" />
                      {t('prDecision.unresolvedThreads', {
                        count: `${decision.unresolvedReviewThreads}${decision.unresolvedReviewThreadsTruncated ? '+' : ''}`,
                      })}
                    </span>
                  )}

                  <button
                    type="button"
                    className={`${styles.pill} ${styles.pillButton} ${CHECKS_TONES[decision.checks.overall]}`}
                    aria-expanded={checksOpen}
                    aria-label={t('prPanel.checks.toggleAria')}
                    data-testid="pr-panel-checks-toggle"
                    onClick={() => setChecksOpen((v) => !v)}
                  >
                    {decision.checks.overall === 'failing' ? (
                      <XCircleIcon size={12} aria-hidden="true" />
                    ) : decision.checks.overall === 'pending' ? (
                      <ClockIcon size={12} aria-hidden="true" />
                    ) : decision.checks.overall === 'passing' ? (
                      <CheckCircle2Icon size={12} aria-hidden="true" />
                    ) : null}
                    {checksCompactLabel}
                    {checksOpen ? (
                      <ChevronDownIcon size={12} aria-hidden="true" />
                    ) : (
                      <ChevronRightIcon size={12} aria-hidden="true" />
                    )}
                  </button>
                </div>

                {checksOpen && (
                  <PrPanelChecksDetails
                    decision={decision}
                    sortedChecks={sortedChecks}
                    canRerunCi={perms.canRerunCi}
                    busyAction={busyAction}
                    onRerunFailedCi={handleRerunFailedCi}
                  />
                )}

                {showReportsBlock && (
                  <PrPanelReportsSection
                    prNumber={prNumber}
                    reports={automationReports}
                    warnings={automationReportWarnings}
                    reportsError={decisionResponse?.automationReportsError}
                    expandedReportIds={expandedReportIds}
                    onToggleReport={toggleReportExpanded}
                    onAddToChatText={onAddToChatText}
                    formatReportAddToChat={formatReportAddToChat}
                  />
                )}

                {(decision.labels.length > 0 || labelsEditorOpen) && (
                  <div
                    className={styles.labelsBlock}
                    data-testid="pr-panel-labels"
                  >
                    <div className={styles.pillRow}>
                      {decision.labels.map((label) => (
                        <span key={label.name} className={styles.labelChip}>
                          <span>{label.name}</span>
                          {perms.canEditLabels && (
                            <button
                              type="button"
                              className={styles.labelRemoveBtn}
                              disabled={busyAction !== null}
                              aria-label={t(
                                'prDecision.actions.removeLabelAria',
                                { label: label.name },
                              )}
                              onClick={() =>
                                handleUpdateLabels(`rm-label:${label.name}`, {
                                  remove: [label.name],
                                })
                              }
                            >
                              <XIcon size={12} aria-hidden="true" />
                            </button>
                          )}
                        </span>
                      ))}
                    </div>

                    {labelsEditorOpen && perms.canEditLabels && (
                      <form
                        className={styles.labelForm}
                        data-testid="pr-panel-label-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const label = newLabelInput.trim();
                          if (label) {
                            handleUpdateLabels(
                              'add-label',
                              { add: [label] },
                              () => setNewLabelInput(''),
                            );
                          }
                        }}
                      >
                        <input
                          type="text"
                          className={styles.labelInput}
                          value={newLabelInput}
                          onChange={(e) => setNewLabelInput(e.target.value)}
                          placeholder={t(
                            'prDecision.actions.addLabelPlaceholder',
                          )}
                          aria-label={t(
                            'prDecision.actions.addLabelPlaceholder',
                          )}
                          data-testid="pr-panel-label-input"
                          disabled={busyAction !== null}
                        />
                        <button
                          type="submit"
                          className={styles.compactBtn}
                          disabled={
                            busyAction !== null || !newLabelInput.trim()
                          }
                          data-testid="pr-panel-label-add"
                        >
                          {t('prDecision.actions.addLabelSubmit')}
                        </button>
                      </form>
                    )}
                  </div>
                )}
              </>
            )}
          </>
        )}

        {activeSection === 'summary' &&
          discussionSupported &&
          discussion &&
          !discussionLoading &&
          !discussionError &&
          !decisionLoading &&
          !decisionError &&
          !refreshing &&
          discussionWorkspace === workspaceCwd &&
          decisionResponse?.workspaceCwd === workspaceCwd &&
          decision?.number === prNumber &&
          decision.url === discussion.url &&
          decision.headSha &&
          decision.headSha === discussion.headSha &&
          (decision.state === 'open' || decision.state === 'draft') && (
            <PrDependencyCandidate
              {...{
                discussion,
                workspaceCwd,
                prUrl,
                prNumber,
                repo,
                onUnmountFocus: () => summaryTabRef.current?.focus(),
              }}
            />
          )}
        {(discussionSupported || decision !== undefined) && (
          <PrDiscussionTimeline
            key={`${prNumber}:${conversationTarget}`}
            prNumber={prNumber}
            prUrl={effectivePrUrl}
            identityKey={discussionIdentityKey}
            draftStore={draftStore}
            pendingReactionSubjects={pendingReactionSubjectIds}
            now={effectiveNow}
            discussion={discussion}
            discussionLoading={discussionLoading}
            discussionError={discussionError}
            onRetryDiscussion={
              discussionSupported && fetchDiscussion
                ? () => void loadDiscussion(true)
                : undefined
            }
            onLoadOlderComments={
              discussionSupported && fetchDiscussion
                ? handleLoadOlderComments
                : undefined
            }
            loadingOlder={loadingOlder}
            fallbackBody={decision?.bodyExcerpt}
            fallbackAuthor={decision?.author}
            fallbackComments={decision?.recentComments}
            initialFragment={initialFragment}
            navigationSeq={navigationSeq}
            onAddToChat={handleDiscussionAddToChat}
            canComment={Boolean(
              discussionSupported && createComment && canShowCommentComposer,
            )}
            canSubmitComment={canSubmitComment}
            onSubmitComment={
              discussionSupported && createComment && canShowCommentComposer
                ? handleCreateComment
                : undefined
            }
            canReplyToThreads={Boolean(
              discussionActionsSupported && replyToReviewThread,
            )}
            onReplyToThread={
              discussionActionsSupported && replyToReviewThread
                ? handleReplyToReviewThread
                : undefined
            }
            canResolveThreads={Boolean(
              discussionActionsSupported && setReviewThreadResolution,
            )}
            onSetThreadResolution={
              discussionActionsSupported && setReviewThreadResolution
                ? handleSetReviewThreadResolution
                : undefined
            }
            canReact={Boolean(discussionActionsSupported && toggleReaction)}
            onToggleReaction={
              discussionActionsSupported && toggleReaction
                ? handleToggleReaction
                : undefined
            }
            hidden={activeSection !== 'summary'}
          />
        )}

        {guideMounted && (
          <PrReviewGuideSection
            workspaceCwd={workspaceCwd}
            prNumber={prNumber}
            prUrl={effectivePrUrl}
            repo={repo}
            currentHeadSha={decision?.headSha}
            supported={guideSupported}
            hidden={activeSection !== 'guide'}
            refreshSeq={guideRefreshSeq}
            onOpenFileDiff={handleOpenGuideFile}
            onAddToChatText={onAddToChatText}
          />
        )}

        {activeSection === 'changes' && (
          <PrPanelChangesSection
            prNumber={prNumber}
            prUrl={effectivePrUrl}
            filesState={filesState}
            filesResetKey={`${workspaceCwd}:${prNumber}:${repo ?? ''}:${filesState.kind === 'ready' ? filesState.data.headSha : ''}:${filesEpoch}:${manualRefreshEpoch}`}
            refreshServerDiffOnFirstExpand={pendingServerDiffRefresh}
            onInitialDiffRefreshConsumed={() =>
              setPendingServerDiffRefresh(false)
            }
            fileFilterQuery={fileFilterQuery}
            onFileFilterChange={setFileFilterQuery}
            onRetry={() => {
              if (
                filesRepositoryChangePausedRef.current &&
                !decisionSupported &&
                !(discussionSupported && hasDiscussionFetcher)
              ) {
                resumeFilesAfterTargetConfirmed();
              } else if (
                filesRepositoryChangePausedRef.current ||
                (filesState.kind === 'error' && filesState.headMismatch)
              ) {
                handleRefreshAll();
              } else {
                void loadFiles();
              }
            }}
            onRefreshPr={handleRefreshAll}
            onDiffHeadMismatch={handleDiffHeadMismatch}
            fetchFileDiff={activeFileDiffFetcher}
            onAddToChatText={onAddToChatText}
            formatFileAddToChat={formatFileAddToChat}
            viewedSupported={viewedFilesSupported}
            pendingViewedPaths={pendingViewedPaths}
            onToggleFileViewed={handleToggleFileViewed}
          />
        )}
      </div>

      {decision?.headSha && (
        <SubmitPrReviewDialog
          open={reviewDialogOpen}
          onOpenChange={setReviewDialogOpen}
          prNumber={prNumber}
          headSha={decision.headSha}
          headMismatch={effectiveHeadMismatch}
          onReloadHead={handleRefreshAll}
          onSubmitReview={(req) =>
            submitWorkspaceGitHubPrReview(
              client,
              workspaceCwd,
              prNumber,
              req,
              selector,
            )
          }
          onCompleted={() =>
            handleAfterMutation(t('prDecision.actions.reviewSubmitted'))
          }
        />
      )}

      {dialogPr && (
        <MergePrDialog
          open={mergeDialogOpen}
          onOpenChange={setMergeDialogOpen}
          pr={dialogPr}
          mergeActions={mergeHandlers}
          stackContext={stackContext}
          onOpenRetarget={
            perms.canRetarget ? () => setRetargetDialogOpen(true) : undefined
          }
          headMismatch={effectiveHeadMismatch}
          panelHeadSha={decisionHeadSha}
          onReloadHead={handleRefreshAll}
          onActionCompleted={(outcome) => {
            if (
              outcome.action === 'merged' ||
              outcome.action === 'auto_merge_enabled'
            ) {
              syncPrHandledInEventInbox(
                true,
                actionExpectedHeadRef.current ?? undefined,
              );
            }
            handleAfterMutation(
              outcome.action === 'merged'
                ? formatPrMergeSuccess(
                    t,
                    t('prDecision.actions.mergeCompleted'),
                    stackContext,
                  )
                : t(
                    outcome.action === 'auto_merge_enabled'
                      ? 'prDecision.actions.autoMergeEnabled'
                      : 'prDecision.actions.autoMergeDisabled',
                  ),
            );
          }}
        />
      )}

      {dialogPr && (
        <DismissPrReviewDialog
          open={dismissDialogOpen}
          onOpenChange={setDismissDialogOpen}
          pr={dialogPr}
          prActions={dismissHandlers}
          onDismissed={(outcome) => {
            syncPrHandledInEventInbox(
              false,
              actionExpectedHeadRef.current ?? undefined,
            );
            handleAfterMutation(
              t('prDecision.actions.dismissCompleted', {
                count: outcome.dismissedCount,
              }),
            );
          }}
        />
      )}
      {dialogPr && perms.canRetarget && (
        <RetargetPrDialog
          open={retargetDialogOpen}
          onOpenChange={setRetargetDialogOpen}
          pr={dialogPr}
          retargetActions={retargetHandlers}
          stackContext={stackContext}
          onRetargeted={(outcome) => {
            handleAfterMutation(
              t('prDecision.actions.baseUpdated', {
                branch: outcome.baseBranch ?? '',
              }),
            );
            if (filesState.kind === 'ready' || filesState.kind === 'loading') {
              void loadFiles();
            }
          }}
        />
      )}
    </div>
  );
}
