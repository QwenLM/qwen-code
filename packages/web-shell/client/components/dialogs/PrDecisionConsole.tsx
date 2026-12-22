/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
  changeWorkspaceGitHubPrState,
  disableWorkspaceGitHubPrAutoMerge,
  dismissWorkspaceGitHubPrReview,
  enableWorkspaceGitHubPrAutoMerge,
  fetchWorkspaceGitHubPrDecision,
  getWorkspaceGitHubPrMergeInfo,
  listWorkspaceGitHubPrBlockingReviews,
  mergeWorkspaceGitHubPr,
  rerunWorkspaceGitHubPrFailedChecks,
  submitWorkspaceGitHubPrReview,
  updateWorkspaceGitHubPrBranch,
  updateWorkspaceGitHubPrLabels,
  type DaemonGitHubPrCheckItem,
  type DaemonGitHubPrDecision,
  type DaemonGitHubPrDecisionResponse,
  type DaemonGitHubPrVerification,
  type DaemonGitHubPullRequest,
  type DaemonGitHubRepoPermission,
  type DaemonPrAutomationFindingSeverity,
  type DaemonPrAutomationReport,
  type DaemonSessionPrInfo,
} from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  MessageSquareIcon,
  RefreshCwIcon,
  RotateCwIcon,
  ShieldCheckIcon,
  TagIcon,
  XCircleIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import {
  resolveDaemonPrActionCompactSession,
  withPrActionPrecompress,
  type PrActionPrecompressResult,
  type RunPrActionPrecompressInput,
} from '../../utils/pr-action-precompress';
import { timeAgo } from '../../utils/timeAgo';
import { DismissPrReviewDialog } from '../sidebar/DismissPrReviewDialog';
import { MergePrDialog } from '../sidebar/MergePrDialog';
import {
  extractPrActionErrorMessage,
  type SessionPrActionHandlers,
  type SessionPrMergeHandlers,
} from '../sidebar/session-pr-actions';
import { SubmitPrReviewDialog } from './SubmitPrReviewDialog';
import styles from './PrDecisionConsole.module.css';

export type PrDecisionSessionFixKind = 'conflict' | 'ci' | 'comments';

export interface PrDecisionSessionFixRequest {
  readonly kind: PrDecisionSessionFixKind;
  readonly prNumber: number;
  readonly prUrl: string;
  readonly headRefName?: string;
  readonly baseRefName?: string;
  readonly headSha?: string;
  readonly sessionId?: string;
  readonly precompress?: PrActionPrecompressResult;
}

export type PrDecisionPrecompressOptions = Omit<
  RunPrActionPrecompressInput,
  'workspaceCwd' | 'signal' | 'onPhaseChange'
>;

export interface PrDecisionConsoleProps {
  pr: DaemonGitHubPullRequest;
  workspaceCwd: string;
  gitCwd?: string;
  gitSessionId?: string;
  repo?: string;
  now: number;
  onDecisionMutated?: () => void;
  onDecisionLoaded?: (decision: DaemonGitHubPrDecision) => void;
  onDispatchSessionFix?: (
    request: PrDecisionSessionFixRequest,
  ) => Promise<void> | void;
  precompress?: PrDecisionPrecompressOptions;
}

const WRITE_PERMISSIONS = new Set<DaemonGitHubRepoPermission>([
  'admin',
  'maintain',
  'write',
]);
const TRIAGE_OR_HIGHER = new Set<DaemonGitHubRepoPermission>([
  'admin',
  'maintain',
  'write',
  'triage',
]);

const FINDING_ORDER: readonly DaemonPrAutomationFindingSeverity[] = [
  'critical',
  'high',
  'medium',
  'low',
  'suggestion',
];

function isSafeHttpUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function mergeGateTone(
  status: DaemonGitHubPrDecision['mergeStateStatus'],
  mergeable: DaemonGitHubPrDecision['mergeable'],
): 'success' | 'warning' | 'danger' | 'neutral' {
  if (mergeable === 'conflicting' || status === 'dirty') return 'danger';
  if (status === 'clean') return 'success';
  if (status === 'behind' || status === 'blocked' || status === 'unstable') {
    return 'warning';
  }
  return 'neutral';
}

function reportToneClass(status: DaemonPrAutomationReport['status']): string {
  switch (status) {
    case 'passed':
      return styles.pillSuccess;
    case 'blocked':
      return styles.pillDanger;
    case 'warning':
    case 'stale':
    case 'pending':
      return styles.pillWarning;
    case 'inconclusive':
    default:
      return styles.pillNeutral;
  }
}

type VerificationTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral';

function isCurrentHeadVerification(
  verification: DaemonGitHubPrVerification,
  currentHeadSha: string | undefined,
  windowTruncated = false,
): boolean {
  if (windowTruncated) return false;
  // Same head identity as session-side `verificationMatchesHead` in
  // prAttention.ts: the wire contract permits 7-64 hex chars on either side,
  // so a short sha is the same commit when it prefixes the other. A payload
  // that claims `isStale: false` for a different head is not current.
  const verificationHead = verification.headSha?.toLowerCase();
  const decisionHead = currentHeadSha?.toLowerCase();
  return Boolean(
    verificationHead &&
      decisionHead &&
      !verification.isStale &&
      (verificationHead.startsWith(decisionHead) ||
        decisionHead.startsWith(verificationHead)),
  );
}

function verificationTone(
  verification: DaemonGitHubPrVerification,
  currentHeadSha: string | undefined,
  windowTruncated = false,
): VerificationTone {
  if (verification.isStale || windowTruncated) return 'neutral';
  if (verification.status === 'running') return 'info';
  if (
    !isCurrentHeadVerification(verification, currentHeadSha, windowTruncated)
  ) {
    return 'neutral';
  }
  switch (verification.status) {
    case 'passed':
      return 'success';
    case 'passed_with_findings':
      return 'warning';
    case 'failed':
      return 'danger';
    case 'inconclusive':
    case 'incomplete':
    default:
      return 'neutral';
  }
}

function verificationToneClass(tone: VerificationTone): string {
  switch (tone) {
    case 'success':
      return styles.pillSuccess;
    case 'warning':
      return styles.pillWarning;
    case 'danger':
      return styles.pillDanger;
    case 'info':
      return styles.pillInfo;
    case 'neutral':
    default:
      return styles.pillNeutral;
  }
}

function isDuplicateVerificationReport(
  report: DaemonPrAutomationReport,
  verification: DaemonGitHubPrVerification | undefined,
): boolean {
  if (!verification || report.source !== 'bot_comment') return false;
  if (report.sandboxedVerification) return true;
  if (verification.url && report.url && verification.url === report.url) {
    return true;
  }
  return Boolean(
    verification.body &&
      report.body &&
      verification.body === report.body &&
      verification.updatedAt &&
      report.updatedAt === verification.updatedAt,
  );
}

function checkStatusRank(status: DaemonGitHubPrCheckItem['status']): number {
  switch (status) {
    case 'failing':
      return 0;
    case 'pending':
      return 1;
    case 'passing':
      return 2;
    case 'skipped':
    default:
      return 3;
  }
}

function reviewStateLabelKey(state: string): string | undefined {
  switch (state) {
    case 'APPROVED':
      return 'prDecision.reviewState.approved';
    case 'CHANGES_REQUESTED':
      return 'prDecision.reviewState.changesRequested';
    case 'COMMENTED':
      return 'prDecision.reviewState.commented';
    case 'DISMISSED':
      return 'prDecision.reviewState.dismissed';
    case 'PENDING':
      return 'prDecision.reviewState.pending';
    default:
      return undefined;
  }
}

function toDialogPrInfo(
  pr: DaemonGitHubPullRequest,
  decision: DaemonGitHubPrDecision,
): DaemonSessionPrInfo {
  const mappedState: DaemonSessionPrInfo['state'] =
    decision.state === 'draft' ? 'open' : decision.state;
  return {
    number: decision.number,
    url: decision.url || pr.url,
    state: mappedState,
    headRefName: decision.headRefName ?? pr.headRefName,
    baseRefName: decision.baseRefName ?? pr.baseRefName,
  };
}

function sessionFixLabel(
  kind: PrDecisionSessionFixKind,
  isZh: boolean,
  busy: boolean,
  precompressing: boolean,
): string {
  if (busy) {
    if (precompressing) {
      return isZh ? '压缩上下文中…' : 'Compressing context…';
    }
    return isZh ? '派发中…' : 'Dispatching…';
  }
  if (kind === 'conflict') return isZh ? '会话解冲突' : 'Resolve conflicts';
  if (kind === 'ci') return isZh ? '会话修 CI' : 'Fix CI';
  return isZh ? '会话处评论' : 'Address comments';
}

function sessionFixFeedback(
  result: PrActionPrecompressResult | undefined,
  isZh: boolean,
): string {
  if (result?.status === 'compressed') {
    return isZh
      ? '已预压缩上下文并派发 PR 修复任务到会话。'
      : 'Context compressed; PR fix dispatched to session.';
  }
  if (result?.status === 'failed_open') {
    return isZh
      ? '上下文预压缩未完成（已降级继续），已派发 PR 修复任务到会话。'
      : 'Context pre-compression skipped (fail-open); PR fix dispatched to session.';
  }
  return isZh ? '已派发 PR 修复任务到会话。' : 'PR fix dispatched to session.';
}

export function PrDecisionConsole({
  pr,
  workspaceCwd,
  gitCwd,
  gitSessionId,
  repo,
  now,
  onDecisionMutated,
  onDecisionLoaded,
  onDispatchSessionFix,
  precompress,
}: PrDecisionConsoleProps) {
  const { client, capabilities } = useWorkspace();
  const { t, language } = useI18n();
  const openExternalLink = useExternalLinkOpener();

  const actionsSupported =
    capabilities?.features?.includes(WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY) ===
    true;

  const [response, setResponse] =
    useState<DaemonGitHubPrDecisionResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [precompressing, setPrecompressing] = useState(false);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);
  const [reviewDialogOpen, setReviewDialogOpen] = useState(false);
  const [mergeDialogOpen, setMergeDialogOpen] = useState(false);
  const [dismissDialogOpen, setDismissDialogOpen] = useState(false);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const [labelsEditorOpen, setLabelsEditorOpen] = useState(false);
  const [newLabelInput, setNewLabelInput] = useState('');
  const [expandedReportIds, setExpandedReportIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [verificationBodyOpen, setVerificationBodyOpen] = useState(false);
  const [checksOpen, setChecksOpen] = useState<boolean | null>(null);
  const [discussionOpen, setDiscussionOpen] = useState(false);

  const loadGenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const precompressAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const clientRef = useRef(client);
  clientRef.current = client;
  const onDecisionMutatedRef = useRef(onDecisionMutated);
  onDecisionMutatedRef.current = onDecisionMutated;
  const onDecisionLoadedRef = useRef(onDecisionLoaded);
  onDecisionLoadedRef.current = onDecisionLoaded;

  const selector = useMemo(
    () => ({
      ...(gitCwd ? { cwd: gitCwd } : {}),
      ...(gitSessionId ? { sessionId: gitSessionId } : {}),
      ...(repo ? { repo } : {}),
    }),
    [gitCwd, gitSessionId, repo],
  );

  const loadDecision = useCallback(
    async (refresh: boolean) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const gen = ++loadGenRef.current;

      if (refresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setLoadError(null);
      try {
        const data = await fetchWorkspaceGitHubPrDecision(
          clientRef.current,
          workspaceCwd,
          pr.number,
          {
            ...selector,
            refresh,
            signal: controller.signal,
          },
        );
        if (controller.signal.aborted || loadGenRef.current !== gen) return;
        setResponse(data);
        onDecisionLoadedRef.current?.(data.decision);
        setChecksOpen((prev) =>
          prev === null
            ? data.decision.checks.failingCount > 0 ||
              data.decision.checks.pendingCount > 0
            : prev,
        );
      } catch (err) {
        if (controller.signal.aborted || loadGenRef.current !== gen) return;
        setLoadError(extractPrActionErrorMessage(err));
        setFeedback((prev) => (prev?.kind === 'success' ? null : prev));
      } finally {
        if (loadGenRef.current === gen) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [workspaceCwd, pr.number, selector],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      precompressAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    precompressAbortRef.current?.abort();
    setPrecompressing(false);
    setResponse(null);
    setFeedback(null);
    setConfirmCloseOpen(false);
    setLabelsEditorOpen(false);
    setNewLabelInput('');
    setExpandedReportIds(new Set());
    setVerificationBodyOpen(false);
    setChecksOpen(null);
    setDiscussionOpen(false);
    void loadDecision(false);
    return () => {
      abortRef.current?.abort();
    };
  }, [loadDecision]);

  const decision = response?.decision;
  const dialogPr = useMemo(
    () => (decision ? toDialogPrInfo(pr, decision) : null),
    [pr, decision],
  );

  const handleAfterMutation = useCallback(
    (resultText?: string, kind: 'success' | 'error' = 'success') => {
      if (resultText) {
        setFeedback({ kind, text: resultText });
      }
      setConfirmCloseOpen(false);
      onDecisionMutatedRef.current?.();
      void loadDecision(true);
    },
    [loadDecision],
  );

  const mergeHandlers = useMemo<SessionPrMergeHandlers>(
    () => ({
      getMergeInfo: () =>
        getWorkspaceGitHubPrMergeInfo(
          client,
          workspaceCwd,
          pr.number,
          selector,
        ),
      merge: (_p, options) =>
        mergeWorkspaceGitHubPr(
          client,
          workspaceCwd,
          pr.number,
          options,
          selector,
        ),
      enableAutoMerge: (_p, options) =>
        enableWorkspaceGitHubPrAutoMerge(
          client,
          workspaceCwd,
          pr.number,
          options,
          selector,
        ),
      disableAutoMerge: () =>
        disableWorkspaceGitHubPrAutoMerge(
          client,
          workspaceCwd,
          pr.number,
          selector,
        ),
    }),
    [client, workspaceCwd, pr.number, selector],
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
          pr.number,
          selector,
        ),
      dismissReview: (_p, reviewId, message) =>
        dismissWorkspaceGitHubPrReview(
          client,
          workspaceCwd,
          pr.number,
          reviewId,
          { message },
          selector,
        ),
    }),
    [client, workspaceCwd, pr.number, selector],
  );

  const runDirectAction = async (
    actionKey: string,
    fn: () => Promise<string | { text: string; kind: 'success' | 'error' }>,
  ) => {
    if (busyAction !== null) return;
    setBusyAction(actionKey);
    setFeedback(null);
    try {
      const result = await fn();
      if (typeof result === 'string') {
        handleAfterMutation(result);
      } else {
        handleAfterMutation(result.text, result.kind);
      }
    } catch (err) {
      setFeedback({
        kind: 'error',
        text:
          extractPrActionErrorMessage(err) || t('prDecision.actions.failed'),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const runSessionFixAction = async (kind: PrDecisionSessionFixKind) => {
    if (
      !onDispatchSessionFix ||
      !decision ||
      busyAction !== null ||
      precompressAbortRef.current !== null
    ) {
      return;
    }
    const controller = new AbortController();
    precompressAbortRef.current = controller;
    const sessionId = precompress?.sessionId ?? gitSessionId;
    const isZh = language.toLowerCase().startsWith('zh');
    setBusyAction(`fix:${kind}`);
    setFeedback(null);
    try {
      let precompressResult: PrActionPrecompressResult | undefined;
      const dispatch = withPrActionPrecompress(
        async () => {
          if (controller.signal.aborted || !mountedRef.current) return;
          await onDispatchSessionFix({
            kind,
            prNumber: decision.number,
            prUrl: decision.url || pr.url,
            headRefName: decision.headRefName ?? pr.headRefName,
            baseRefName: decision.baseRefName ?? pr.baseRefName,
            headSha: decision.headSha,
            sessionId,
            ...(precompressResult ? { precompress: precompressResult } : {}),
          });
        },
        {
          precompress: precompress
            ? {
                ...precompress,
                sessionId,
                workspaceCwd,
                signal: controller.signal,
                compactSession:
                  precompress.compactSession ??
                  resolveDaemonPrActionCompactSession(client, workspaceCwd),
                onPhaseChange: (phase) => {
                  if (mountedRef.current) {
                    setPrecompressing(phase === 'compressing');
                  }
                },
              }
            : undefined,
          onPrecompressResult: (result) => {
            precompressResult = result;
          },
        },
      );
      await dispatch();
      if (mountedRef.current && !controller.signal.aborted) {
        setFeedback({
          kind: 'success',
          text: sessionFixFeedback(precompressResult, isZh),
        });
      }
    } catch (err) {
      if (mountedRef.current && !controller.signal.aborted) {
        setFeedback({
          kind: 'error',
          text:
            extractPrActionErrorMessage(err) || t('prDecision.actions.failed'),
        });
      }
    } finally {
      if (precompressAbortRef.current === controller) {
        precompressAbortRef.current = null;
      }
      if (mountedRef.current) {
        setPrecompressing(false);
        setBusyAction(null);
      }
    }
  };

  const sortedChecks = useMemo(() => {
    if (!decision) return [];
    return [...decision.checks.items].sort(
      (a, b) =>
        checkStatusRank(a.status) - checkStatusRank(b.status) ||
        a.name.localeCompare(b.name),
    );
  }, [decision]);

  const rerunnableFailedRunIds = useMemo(() => {
    if (!decision) return [];
    const ids = new Set<string>();
    for (const item of decision.checks.items) {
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

  if (loading && !decision) {
    return (
      <section
        className={styles.console}
        data-testid="pr-decision-console"
        aria-busy="true"
      >
        <div className={styles.card}>
          <span className={styles.sectionMeta}>{t('prDecision.loading')}</span>
        </div>
      </section>
    );
  }

  if (loadError && !decision) {
    return (
      <section className={styles.console} data-testid="pr-decision-console">
        <div
          className={styles.card}
          role="alert"
          data-testid="pr-decision-error"
        >
          <span>{t('prDecision.error')}</span>
          <span className={styles.sectionMeta}>{loadError}</span>
          <div>
            <button
              type="button"
              className={styles.actionBtn}
              onClick={() => {
                void loadDecision(false);
              }}
              data-testid="pr-decision-retry"
            >
              <RefreshCwIcon size={14} aria-hidden="true" />
              <span>{t('prDecision.retry')}</span>
            </button>
          </div>
        </div>
      </section>
    );
  }

  if (!decision) return null;

  const isOpenOrDraft = decision.state === 'open' || decision.state === 'draft';
  const canWrite =
    WRITE_PERMISSIONS.has(decision.viewerPermission) ||
    decision.viewerCanMergeAsAdmin === true;
  const canTriage = TRIAGE_OR_HIGHER.has(decision.viewerPermission) || canWrite;
  const canSubmitReview =
    actionsSupported && isOpenOrDraft && Boolean(decision.headSha);
  const canMerge =
    actionsSupported &&
    decision.state === 'open' &&
    !decision.isDraft &&
    canWrite;
  const canDismiss =
    actionsSupported &&
    isOpenOrDraft &&
    canWrite &&
    decision.blockingReviews.length > 0;
  const canUpdateBranch =
    actionsSupported &&
    isOpenOrDraft &&
    canWrite &&
    Boolean(decision.headSha) &&
    decision.mergeable !== 'conflicting';
  const canRerunCi =
    actionsSupported &&
    isOpenOrDraft &&
    canWrite &&
    Boolean(decision.headSha) &&
    rerunnableFailedRunIds.length > 0;
  const canChangeState =
    actionsSupported && canWrite && decision.state !== 'merged';
  const canEditLabels = actionsSupported && canTriage;
  const canFixConflict =
    Boolean(onDispatchSessionFix) &&
    isOpenOrDraft &&
    (decision.mergeable === 'conflicting' ||
      decision.mergeStateStatus === 'dirty');
  const canFixCi =
    Boolean(onDispatchSessionFix) &&
    isOpenOrDraft &&
    decision.checks.failingCount > 0;
  const canFixComments =
    Boolean(onDispatchSessionFix) &&
    isOpenOrDraft &&
    (decision.unresolvedReviewThreads > 0 ||
      decision.blockingReviews.length > 0 ||
      decision.reviewDecision === 'changes_requested');
  const canDispatchSessionFix = canFixConflict || canFixCi || canFixComments;
  const showActionBar =
    (actionsSupported &&
      (canSubmitReview ||
        canMerge ||
        canDismiss ||
        canUpdateBranch ||
        canRerunCi ||
        canChangeState)) ||
    canDispatchSessionFix;
  const isZh = language.toLowerCase().startsWith('zh');

  const gateTone = mergeGateTone(decision.mergeStateStatus, decision.mergeable);
  const gatePillClass =
    gateTone === 'success'
      ? styles.pillSuccess
      : gateTone === 'danger'
        ? styles.pillDanger
        : gateTone === 'warning'
          ? styles.pillWarning
          : styles.pillNeutral;

  const effectiveGateStatus =
    decision.mergeable === 'conflicting'
      ? 'dirty'
      : (decision.mergeStateStatus ?? (decision.isDraft ? 'draft' : 'unknown'));

  const verification = decision.verification;
  const verificationWindowTruncated = Boolean(
    decision.verificationWindowTruncated,
  );
  const verificationCurrentHead = verification
    ? isCurrentHeadVerification(
        verification,
        decision.headSha,
        verificationWindowTruncated,
      )
    : false;
  const verificationToneValue = verification
    ? verificationTone(
        verification,
        decision.headSha,
        verificationWindowTruncated,
      )
    : undefined;
  const automationReports = (response?.automationReports ?? []).filter(
    (report) => !isDuplicateVerificationReport(report, verification),
  );
  const automationReportWarnings = response?.automationReportWarnings ?? [];
  const showReportsBlock =
    automationReports.length > 0 ||
    automationReportWarnings.length > 0 ||
    Boolean(response?.automationReportsError);
  const approvedByLogins = `${decision.approvedBy.map((u) => `@${u}`).join(', ')}${decision.approvedByTruncated ? ', …' : ''}`;
  const unresolvedThreadsCount = `${decision.unresolvedReviewThreads}${decision.unresolvedReviewThreadsTruncated ? '+' : ''}`;
  const blockingReviewsCount = `${decision.blockingReviews.length}${decision.blockingReviewsTruncated ? '+' : ''}`;

  return (
    <section className={styles.console} data-testid="pr-decision-console">
      <div className={styles.card}>
        <div className={styles.topRow}>
          <div className={styles.pillRow}>
            {decision.viewerPermission !== 'unknown' && (
              <span
                className={`${styles.pill} ${canWrite ? styles.pillInfo : styles.pillNeutral}`}
                data-testid="pr-decision-permission"
              >
                <ShieldCheckIcon size={12} aria-hidden="true" />
                <span>
                  {t(`prDecision.permission.${decision.viewerPermission}`)}
                </span>
              </span>
            )}
            {decision.headSha && (
              <code className={styles.monoCode} data-testid="pr-decision-sha">
                {decision.headSha.slice(0, 7)}
              </code>
            )}
            {decision.isCrossRepository && (
              <span className={`${styles.pill} ${styles.pillNeutral}`}>
                {t('prDecision.forkBadge')}
              </span>
            )}
            {decision.additions !== undefined &&
              decision.deletions !== undefined &&
              decision.changedFiles !== undefined && (
                <span className={styles.sectionMeta}>
                  {t('prDecision.diffScale', {
                    additions: decision.additions,
                    deletions: decision.deletions,
                    files: decision.changedFiles,
                  })}
                </span>
              )}
          </div>

          <button
            type="button"
            className={styles.actionBtn}
            disabled={refreshing}
            aria-busy={refreshing || undefined}
            onClick={() => {
              void loadDecision(true);
            }}
            data-testid="pr-decision-refresh"
          >
            <RefreshCwIcon
              size={14}
              className={refreshing ? styles.spinIcon : undefined}
              aria-hidden="true"
            />
            <span>
              {refreshing
                ? t('prDecision.refreshing')
                : t('prDecision.refresh')}
            </span>
          </button>
        </div>

        {loadError && (
          <div
            role="alert"
            className={`${styles.feedbackBanner} ${styles.feedbackError}`}
            data-testid="pr-decision-refresh-error"
          >
            <AlertCircleIcon size={14} aria-hidden="true" />
            <span>
              {t('prDecision.error')} {loadError}
            </span>
            <button
              type="button"
              className={styles.actionBtn}
              onClick={() => {
                void loadDecision(true);
              }}
              data-testid="pr-decision-refresh-retry"
            >
              <RefreshCwIcon size={14} aria-hidden="true" />
              <span>{t('prDecision.retry')}</span>
            </button>
          </div>
        )}

        {verification && verificationToneValue && (
          <div
            className={`${styles.verificationCard} ${
              verificationToneValue === 'success'
                ? styles.verificationCardSuccess
                : verificationToneValue === 'danger'
                  ? styles.verificationCardDanger
                  : verificationToneValue === 'warning'
                    ? styles.verificationCardWarning
                    : ''
            }`}
            data-testid="pr-decision-verification"
            data-tone={verificationToneValue}
            data-stale={verification.isStale ? 'true' : 'false'}
          >
            <div className={styles.reportHeader}>
              <div className={styles.pillRow}>
                <span
                  className={`${styles.pill} ${verificationToneClass(
                    verificationToneValue,
                  )}`}
                  data-testid="pr-decision-verification-status"
                >
                  {verification.status === 'passed' ? (
                    <CheckCircle2Icon size={12} aria-hidden="true" />
                  ) : verification.status === 'failed' ? (
                    <XCircleIcon size={12} aria-hidden="true" />
                  ) : verification.status === 'running' ? (
                    <ClockIcon size={12} aria-hidden="true" />
                  ) : (
                    <AlertCircleIcon size={12} aria-hidden="true" />
                  )}
                  <span>
                    {t(`prDecision.verification.status.${verification.status}`)}
                  </span>
                </span>
                {verification.reason && (
                  <span
                    className={`${styles.pill} ${
                      verification.status === 'passed' &&
                      verification.reason === 'merge_ready' &&
                      verificationCurrentHead
                        ? styles.pillSuccess
                        : styles.pillNeutral
                    }`}
                    data-testid="pr-decision-verification-reason"
                  >
                    <span>
                      {t(
                        `prDecision.verification.reason.${verification.reason}`,
                      )}
                    </span>
                  </span>
                )}
                {verification.isStale && verification.headSha && (
                  <span
                    className={`${styles.pill} ${styles.pillWarning}`}
                    data-testid="pr-decision-verification-stale"
                  >
                    <span>
                      {t('prDecision.verification.staleHead', {
                        sha: verification.headSha.slice(0, 7),
                      })}
                    </span>
                  </span>
                )}
                {verificationWindowTruncated && (
                  <span
                    className={`${styles.pill} ${styles.pillWarning}`}
                    title={t('prDecision.verification.windowTruncatedHint')}
                    data-testid="pr-decision-verification-window-truncated"
                  >
                    <span>{t('prDecision.verification.windowTruncated')}</span>
                  </span>
                )}
                {verification.headSha &&
                  !verification.isStale &&
                  !decision.headSha && (
                    <code className={styles.monoCode}>
                      {verification.headSha.slice(0, 7)}
                    </code>
                  )}
              </div>
              <div className={styles.pillRow}>
                {verification.body && (
                  <button
                    type="button"
                    className={styles.actionBtn}
                    data-testid="pr-decision-verification-toggle"
                    aria-expanded={verificationBodyOpen}
                    onClick={() => setVerificationBodyOpen((open) => !open)}
                  >
                    {t(
                      verificationBodyOpen
                        ? 'prDecision.verification.hideBody'
                        : 'prDecision.verification.showBody',
                    )}
                  </button>
                )}
                {isSafeHttpUrl(verification.url) && (
                  <a
                    href={verification.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={t('prDecision.verification.openReportAria')}
                    className={styles.inlineLink}
                    data-testid="pr-decision-verification-open"
                    onClick={(event) =>
                      openExternalLink(event, verification.url!)
                    }
                  >
                    <ExternalLinkIcon size={13} aria-hidden="true" />
                  </a>
                )}
              </div>
            </div>
            <div className={styles.pillRow}>
              <span
                className={styles.sectionMeta}
                data-testid="pr-decision-verification-heading"
              >
                {t('prDecision.verification.heading')}
              </span>
              {verification.assertionsPassed !== undefined &&
                verification.assertionsFailed !== undefined &&
                verification.assertionsTotal !== undefined && (
                  <span
                    className={styles.sectionMeta}
                    data-testid="pr-decision-verification-assertions"
                  >
                    {t('prDecision.verification.assertions', {
                      passed: verification.assertionsPassed,
                      failed: verification.assertionsFailed,
                      total: verification.assertionsTotal,
                    })}
                  </span>
                )}
              <span
                className={styles.sectionMeta}
                data-testid="pr-decision-verification-updated"
              >
                {t('prDecision.verification.updated', {
                  time: (() => {
                    const ms = Date.parse(verification.updatedAt);
                    return Number.isFinite(ms)
                      ? timeAgo(ms / 1000, now, language)
                      : verification.updatedAt;
                  })(),
                })}
              </span>
            </div>
            {verificationBodyOpen && verification.body && (
              <>
                <pre
                  className={styles.reportBody}
                  data-testid="pr-decision-verification-body"
                >
                  {verification.body}
                </pre>
                {verification.bodyTruncated && (
                  <span
                    className={styles.sectionMeta}
                    data-testid="pr-decision-verification-truncated"
                  >
                    {t('prDecision.verification.bodyTruncated')}
                  </span>
                )}
              </>
            )}
          </div>
        )}

        {!verification && verificationWindowTruncated && (
          <div
            className={styles.verificationCard}
            data-testid="pr-decision-verification-window-truncated"
          >
            <span className={styles.sectionMeta}>
              {t('prDecision.verification.windowTruncatedHint')}
            </span>
          </div>
        )}

        <div className={styles.pillRow} data-testid="pr-decision-signals">
          {isOpenOrDraft && (
            <span
              className={`${styles.pill} ${gatePillClass}`}
              data-testid="pr-decision-merge-gate"
            >
              <GitMergeIcon size={12} aria-hidden="true" />
              <span>{t(`prDecision.mergeGate.${effectiveGateStatus}`)}</span>
            </span>
          )}
          {decision.autoMergeRequest && (
            <span className={`${styles.pill} ${styles.pillInfo}`}>
              <ClockIcon size={12} aria-hidden="true" />
              <span>{t('prDecision.autoMergeOn')}</span>
            </span>
          )}
          {decision.approvedBy.length > 0 && (
            <span
              className={`${styles.pill} ${styles.pillSuccess}`}
              data-testid="pr-decision-approved-by"
            >
              <CheckCircle2Icon size={12} aria-hidden="true" />
              <span>
                {t('prDecision.approvedBy', {
                  logins: approvedByLogins,
                })}
              </span>
            </span>
          )}
          {decision.blockingReviews.length > 0 && (
            <span
              className={`${styles.pill} ${styles.pillDanger}`}
              data-testid="pr-decision-blocking-reviews"
            >
              <XCircleIcon size={12} aria-hidden="true" />
              <span>
                {t('prDecision.blockingReviewsCount', {
                  count: blockingReviewsCount,
                })}
              </span>
            </span>
          )}
          {(decision.unresolvedReviewThreads > 0 ||
            decision.unresolvedReviewThreadsTruncated) && (
            <span
              className={`${styles.pill} ${styles.pillWarning}`}
              data-testid="pr-decision-unresolved-threads"
            >
              <MessageSquareIcon size={12} aria-hidden="true" />
              <span>
                {t('prDecision.unresolvedThreads', {
                  count: unresolvedThreadsCount,
                })}
              </span>
            </span>
          )}
        </div>

        {showReportsBlock && (
          <div
            className={styles.reportsList}
            data-testid="pr-decision-automation-reports"
          >
            <span className={styles.sectionMeta}>
              {t('prDecision.reports.heading')}
            </span>
            {automationReportWarnings.length > 0 && (
              <div
                className={styles.sectionMeta}
                data-testid="pr-decision-report-warnings"
              >
                {automationReportWarnings.map((warning, index) => (
                  <div key={`${index}:${warning}`}>{warning}</div>
                ))}
              </div>
            )}
            {response?.automationReportsError &&
              automationReports.length === 0 && (
                <span className={styles.sectionMeta}>
                  {t('prDecision.reports.error')}
                </span>
              )}
            {automationReports.map((report) => {
              const expanded = expandedReportIds.has(report.id);
              const truncatedVerificationReport =
                verificationWindowTruncated &&
                !verification &&
                report.source === 'bot_comment' &&
                report.sandboxedVerification === true;
              const findingEntries = FINDING_ORDER.filter(
                (sev) =>
                  typeof report.findings?.[sev] === 'number' &&
                  (report.findings[sev] ?? 0) > 0,
              );
              return (
                <div
                  key={report.id}
                  className={styles.reportCard}
                  data-testid={`pr-automation-report-${report.id}`}
                >
                  <div className={styles.reportHeader}>
                    <div className={styles.pillRow}>
                      <span
                        className={`${styles.pill} ${
                          truncatedVerificationReport
                            ? styles.pillNeutral
                            : reportToneClass(report.status)
                        }`}
                        data-testid={`pr-automation-report-status-${report.id}`}
                      >
                        {report.isStale && report.headSha
                          ? t('prDecision.reports.staleCommit', {
                              sha: report.headSha.slice(0, 7),
                            })
                          : t(`prDecision.reports.status.${report.status}`)}
                      </span>
                      {truncatedVerificationReport && (
                        <span
                          className={`${styles.pill} ${styles.pillWarning}`}
                          title={t(
                            'prDecision.verification.windowTruncatedHint',
                          )}
                          data-testid={`pr-automation-report-window-truncated-${report.id}`}
                        >
                          <span>
                            {t('prDecision.verification.windowTruncated')}
                          </span>
                        </span>
                      )}
                      <strong>{report.name}</strong>
                      {report.verdict && (
                        <code className={styles.monoCode}>
                          {report.verdict}
                        </code>
                      )}
                    </div>
                    <div className={styles.pillRow}>
                      {report.body && (
                        <button
                          type="button"
                          className={styles.actionBtn}
                          data-testid={`pr-automation-report-toggle-${report.id}`}
                          onClick={() => {
                            setExpandedReportIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(report.id)) {
                                next.delete(report.id);
                              } else {
                                next.add(report.id);
                              }
                              return next;
                            });
                          }}
                        >
                          {t(
                            expanded
                              ? 'prDecision.reports.hideBody'
                              : 'prDecision.reports.showBody',
                          )}
                        </button>
                      )}
                      {isSafeHttpUrl(report.url) && (
                        <a
                          href={report.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={t('prDecision.reports.openReportAria', {
                            name: report.name,
                          })}
                          className={styles.inlineLink}
                          onClick={(event) =>
                            openExternalLink(event, report.url!)
                          }
                        >
                          <ExternalLinkIcon size={13} aria-hidden="true" />
                        </a>
                      )}
                    </div>
                  </div>
                  {findingEntries.length > 0 && (
                    <div className={styles.pillRow}>
                      {findingEntries.map((sev) => (
                        <span
                          key={sev}
                          className={`${styles.pill} ${
                            sev === 'critical' || sev === 'high'
                              ? styles.pillDanger
                              : styles.pillWarning
                          }`}
                        >
                          {t(`prDecision.reports.finding.${sev}`, {
                            count: report.findings?.[sev] ?? 0,
                          })}
                        </span>
                      ))}
                    </div>
                  )}
                  {report.summary && (
                    <p className={styles.reportSummary}>{report.summary}</p>
                  )}
                  {expanded && report.body && (
                    <pre
                      className={styles.reportBody}
                      data-testid={`pr-automation-report-body-${report.id}`}
                    >
                      {report.body}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {(decision.labels.length > 0 || canEditLabels) && (
          <div className={styles.pillRow} data-testid="pr-decision-labels">
            {decision.labels.map((label) => (
              <span key={label.name} className={styles.labelChip}>
                <span>{label.name}</span>
                {canEditLabels && (
                  <button
                    type="button"
                    className={styles.labelRemoveBtn}
                    disabled={busyAction !== null}
                    aria-label={t('prDecision.actions.removeLabelAria', {
                      label: label.name,
                    })}
                    onClick={() => {
                      void runDirectAction(
                        `rm-label:${label.name}`,
                        async () => {
                          await updateWorkspaceGitHubPrLabels(
                            client,
                            workspaceCwd,
                            pr.number,
                            { remove: [label.name] },
                            selector,
                          );
                          return t('prDecision.actions.labelsUpdated');
                        },
                      );
                    }}
                  >
                    <XIcon size={12} aria-hidden="true" />
                  </button>
                )}
              </span>
            ))}
            {canEditLabels && (
              <button
                type="button"
                className={styles.actionBtn}
                disabled={busyAction !== null}
                data-testid="pr-decision-labels-toggle"
                onClick={() => setLabelsEditorOpen((v) => !v)}
              >
                <TagIcon size={13} aria-hidden="true" />
                <span>{t('prDecision.actions.labels')}</span>
              </button>
            )}
          </div>
        )}

        {labelsEditorOpen && canEditLabels && (
          <form
            className={styles.labelForm}
            onSubmit={(event) => {
              event.preventDefault();
              const label = newLabelInput.trim();
              if (!label) return;
              void runDirectAction('add-label', async () => {
                await updateWorkspaceGitHubPrLabels(
                  client,
                  workspaceCwd,
                  pr.number,
                  { add: [label] },
                  selector,
                );
                setNewLabelInput('');
                return t('prDecision.actions.labelsUpdated');
              });
            }}
          >
            <input
              type="text"
              className={styles.labelInput}
              value={newLabelInput}
              onChange={(e) => setNewLabelInput(e.target.value)}
              placeholder={t('prDecision.actions.addLabelPlaceholder')}
              aria-label={t('prDecision.actions.addLabelPlaceholder')}
              data-testid="pr-decision-label-input"
              disabled={busyAction !== null}
            />
            <button
              type="submit"
              className={styles.actionBtn}
              disabled={busyAction !== null || !newLabelInput.trim()}
              data-testid="pr-decision-label-add"
            >
              {t('prDecision.actions.addLabelSubmit')}
            </button>
          </form>
        )}

        {showActionBar && (
          <div
            className={styles.actionBar}
            data-testid="pr-decision-action-bar"
          >
            {(
              [
                ['conflict', canFixConflict, GitBranchIcon],
                ['ci', canFixCi, RotateCwIcon],
                ['comments', canFixComments, MessageSquareIcon],
              ] as const
            ).map(([kind, visible, Icon]) =>
              visible ? (
                <button
                  key={kind}
                  type="button"
                  className={styles.actionBtn}
                  disabled={busyAction !== null}
                  aria-busy={busyAction === `fix:${kind}` ? 'true' : undefined}
                  data-precompressing={
                    busyAction === `fix:${kind}` && precompressing
                      ? 'true'
                      : undefined
                  }
                  data-testid={`pr-decision-fix-${kind}-btn`}
                  onClick={() => {
                    void runSessionFixAction(kind);
                  }}
                >
                  <Icon size={14} aria-hidden="true" />
                  <span>
                    {sessionFixLabel(
                      kind,
                      isZh,
                      busyAction === `fix:${kind}`,
                      precompressing,
                    )}
                  </span>
                </button>
              ) : null,
            )}
            {canSubmitReview && (
              <button
                type="button"
                className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
                disabled={busyAction !== null}
                data-testid="pr-decision-review-btn"
                onClick={() => setReviewDialogOpen(true)}
              >
                <CheckCircle2Icon size={14} aria-hidden="true" />
                <span>{t('prDecision.actions.review')}</span>
              </button>
            )}
            {canMerge && (
              <button
                type="button"
                className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
                disabled={busyAction !== null}
                data-testid="pr-decision-merge-btn"
                onClick={() => setMergeDialogOpen(true)}
              >
                <GitMergeIcon size={14} aria-hidden="true" />
                <span>{t('prDecision.actions.merge')}</span>
              </button>
            )}
            {canDismiss && (
              <button
                type="button"
                className={styles.actionBtn}
                disabled={busyAction !== null}
                data-testid="pr-decision-dismiss-btn"
                onClick={() => setDismissDialogOpen(true)}
              >
                <ShieldCheckIcon size={14} aria-hidden="true" />
                <span>{t('prDecision.actions.dismiss')}</span>
              </button>
            )}
            {canUpdateBranch && (
              <button
                type="button"
                className={styles.actionBtn}
                disabled={busyAction !== null}
                data-testid="pr-decision-update-branch-btn"
                onClick={() => {
                  if (!decision.headSha) return;
                  const expectedHeadSha = decision.headSha;
                  void runDirectAction('update-branch', async () => {
                    await updateWorkspaceGitHubPrBranch(
                      client,
                      workspaceCwd,
                      pr.number,
                      { expectedHeadSha },
                      selector,
                    );
                    return t('prDecision.actions.branchUpdated');
                  });
                }}
              >
                <GitBranchIcon size={14} aria-hidden="true" />
                <span>
                  {busyAction === 'update-branch'
                    ? t('prDecision.actions.updatingBranch')
                    : t('prDecision.actions.updateBranch')}
                </span>
              </button>
            )}
            {canRerunCi && (
              <button
                type="button"
                className={styles.actionBtn}
                disabled={busyAction !== null}
                data-testid="pr-decision-rerun-ci-btn"
                onClick={() => {
                  if (!decision.headSha) return;
                  const expectedHeadSha = decision.headSha;
                  const requestedRunIds = rerunnableFailedRunIds.slice(0, 10);
                  const notQueuedCount =
                    rerunnableFailedRunIds.length - requestedRunIds.length;
                  void runDirectAction('rerun-ci', async () => {
                    const res = await rerunWorkspaceGitHubPrFailedChecks(
                      client,
                      workspaceCwd,
                      pr.number,
                      {
                        expectedHeadSha,
                        runIds: requestedRunIds,
                      },
                      selector,
                    );
                    if (res.failedRuns.length > 0) {
                      const detail = res.failedRuns[0]?.message;
                      let text = t('prDecision.actions.rerunFailed', {
                        count: res.failedRuns.length,
                      });
                      if (res.rerunRunIds.length > 0) {
                        text += ` ${t('prDecision.actions.rerunQueued', {
                          count: res.rerunRunIds.length,
                        })}`;
                      }
                      if (notQueuedCount > 0) {
                        text += ` ${t('prDecision.actions.rerunMoreNotQueued', {
                          count: notQueuedCount,
                        })}`;
                      }
                      return {
                        kind: 'error' as const,
                        text: `${text}${detail ? ` ${detail}` : ''}`,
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
                    let text = t('prDecision.actions.rerunQueued', {
                      count: res.rerunRunIds.length,
                    });
                    if (notQueuedCount > 0) {
                      text += ` ${t('prDecision.actions.rerunMoreNotQueued', {
                        count: notQueuedCount,
                      })}`;
                    }
                    return text;
                  });
                }}
              >
                <RotateCwIcon size={14} aria-hidden="true" />
                <span>
                  {busyAction === 'rerun-ci'
                    ? t('prDecision.actions.rerunningCi')
                    : t('prDecision.actions.rerunCi')}
                </span>
              </button>
            )}
            {canChangeState && isOpenOrDraft && (
              <button
                type="button"
                className={styles.actionBtn}
                disabled={busyAction !== null}
                data-testid="pr-decision-draft-toggle-btn"
                onClick={() => {
                  const action = decision.isDraft ? 'ready' : 'draft';
                  void runDirectAction(`state:${action}`, async () => {
                    await changeWorkspaceGitHubPrState(
                      client,
                      workspaceCwd,
                      pr.number,
                      { action },
                      selector,
                    );
                    return t('prDecision.actions.stateUpdated');
                  });
                }}
              >
                {decision.isDraft ? (
                  <GitPullRequestIcon size={14} aria-hidden="true" />
                ) : (
                  <GitPullRequestDraftIcon size={14} aria-hidden="true" />
                )}
                <span>
                  {t(
                    decision.isDraft
                      ? 'prDecision.actions.markReady'
                      : 'prDecision.actions.convertDraft',
                  )}
                </span>
              </button>
            )}
            {canChangeState && isOpenOrDraft && !confirmCloseOpen && (
              <button
                type="button"
                className={`${styles.actionBtn} ${styles.actionBtnDanger}`}
                disabled={busyAction !== null}
                data-testid="pr-decision-close-btn"
                onClick={() => setConfirmCloseOpen(true)}
              >
                <GitPullRequestClosedIcon size={14} aria-hidden="true" />
                <span>{t('prDecision.actions.closePr')}</span>
              </button>
            )}
            {canChangeState && isOpenOrDraft && confirmCloseOpen && (
              <>
                <button
                  type="button"
                  className={`${styles.actionBtn} ${styles.actionBtnDanger}`}
                  disabled={busyAction !== null}
                  data-testid="pr-decision-close-confirm-btn"
                  onClick={() => {
                    void runDirectAction('state:close', async () => {
                      await changeWorkspaceGitHubPrState(
                        client,
                        workspaceCwd,
                        pr.number,
                        { action: 'close' },
                        selector,
                      );
                      return t('prDecision.actions.stateUpdated');
                    });
                  }}
                >
                  <span>{t('prDecision.actions.confirmClosePr')}</span>
                </button>
                <button
                  type="button"
                  className={styles.actionBtn}
                  disabled={busyAction !== null}
                  onClick={() => setConfirmCloseOpen(false)}
                >
                  <span>{t('prDecision.actions.cancel')}</span>
                </button>
              </>
            )}
            {canChangeState && decision.state === 'closed' && (
              <button
                type="button"
                className={styles.actionBtn}
                disabled={busyAction !== null}
                data-testid="pr-decision-reopen-btn"
                onClick={() => {
                  void runDirectAction('state:reopen', async () => {
                    await changeWorkspaceGitHubPrState(
                      client,
                      workspaceCwd,
                      pr.number,
                      { action: 'reopen' },
                      selector,
                    );
                    return t('prDecision.actions.stateUpdated');
                  });
                }}
              >
                <GitPullRequestIcon size={14} aria-hidden="true" />
                <span>{t('prDecision.actions.reopenPr')}</span>
              </button>
            )}
          </div>
        )}

        {feedback && (
          <div
            role={feedback.kind === 'error' ? 'alert' : 'status'}
            className={`${styles.feedbackBanner} ${
              feedback.kind === 'error'
                ? styles.feedbackError
                : styles.feedbackSuccess
            }`}
            data-testid="pr-decision-feedback"
          >
            {feedback.kind === 'error' ? (
              <AlertCircleIcon size={14} aria-hidden="true" />
            ) : (
              <CheckCircle2Icon size={14} aria-hidden="true" />
            )}
            <span>{feedback.text}</span>
          </div>
        )}
      </div>

      <div
        className={styles.sectionBox}
        data-testid="pr-decision-checks-section"
      >
        <button
          type="button"
          className={styles.sectionToggle}
          aria-expanded={Boolean(checksOpen)}
          data-testid="pr-decision-checks-toggle"
          onClick={() => setChecksOpen((v) => !v)}
        >
          <span className={styles.pillRow}>
            {checksOpen ? (
              <ChevronDownIcon size={15} aria-hidden="true" />
            ) : (
              <ChevronRightIcon size={15} aria-hidden="true" />
            )}
            <span>{t('prDecision.checks.heading')}</span>
          </span>
          <span className={styles.sectionMeta}>
            {t('prDecision.checks.summary', {
              failing: decision.checks.failingCount,
              pending: decision.checks.pendingCount,
              passing: decision.checks.passingCount,
            })}
          </span>
        </button>
        {decision.checks.truncated && (
          <div
            className={styles.checksNotice}
            data-testid="pr-decision-checks-truncated"
          >
            {t('prDecision.checks.truncated')}
          </div>
        )}
        {checksOpen && (
          <div className={styles.sectionContent}>
            {sortedChecks.length === 0 ? (
              <span className={styles.sectionMeta}>
                {t('prDecision.checks.empty')}
              </span>
            ) : (
              sortedChecks.map((check) => (
                <div
                  key={`${check.workflowName ?? ''}:${check.name}:${check.jobId ?? ''}`}
                  className={styles.checkRow}
                  data-testid="pr-decision-check-row"
                >
                  <div className={styles.checkNameWrap}>
                    {check.status === 'failing' ? (
                      <XCircleIcon
                        size={14}
                        className={styles.pillDanger}
                        aria-hidden="true"
                      />
                    ) : check.status === 'pending' ? (
                      <ClockIcon
                        size={14}
                        className={styles.pillWarning}
                        aria-hidden="true"
                      />
                    ) : (
                      <CheckCircle2Icon
                        size={14}
                        className={styles.pillSuccess}
                        aria-hidden="true"
                      />
                    )}
                    <div>
                      <div className={styles.checkName}>{check.name}</div>
                      {check.workflowName && (
                        <div className={styles.checkWorkflow}>
                          {check.workflowName}
                        </div>
                      )}
                    </div>
                  </div>
                  {isSafeHttpUrl(check.detailsUrl) && (
                    <a
                      href={check.detailsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={styles.inlineLink}
                      onClick={(event) =>
                        openExternalLink(event, check.detailsUrl!)
                      }
                    >
                      <span>{t('prDecision.checks.viewLogs')}</span>
                      <ExternalLinkIcon size={12} aria-hidden="true" />
                    </a>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </div>

      <div
        className={styles.sectionBox}
        data-testid="pr-decision-discussion-section"
      >
        <button
          type="button"
          className={styles.sectionToggle}
          aria-expanded={discussionOpen}
          data-testid="pr-decision-discussion-toggle"
          onClick={() => setDiscussionOpen((v) => !v)}
        >
          <span className={styles.pillRow}>
            {discussionOpen ? (
              <ChevronDownIcon size={15} aria-hidden="true" />
            ) : (
              <ChevronRightIcon size={15} aria-hidden="true" />
            )}
            <span>{t('prDecision.discussion.heading')}</span>
          </span>
          <span className={styles.sectionMeta}>
            {t('prDecision.discussion.commentsCount', {
              count: decision.recentComments.length,
            })}
          </span>
        </button>
        {discussionOpen && (
          <div className={styles.sectionContent}>
            {!decision.bodyExcerpt && decision.recentComments.length === 0 ? (
              <span className={styles.sectionMeta}>
                {t('prDecision.discussion.empty')}
              </span>
            ) : (
              <>
                {decision.bodyExcerpt && (
                  <div className={styles.commentCard}>
                    <div className={styles.commentMeta}>
                      <strong>@{decision.author}</strong>
                    </div>
                    <p className={styles.commentBody}>{decision.bodyExcerpt}</p>
                  </div>
                )}
                {decision.recentComments.map((comment) => {
                  const tsSec =
                    Date.parse(comment.updatedAt ?? comment.createdAt) / 1000;
                  const stateKey = comment.state
                    ? reviewStateLabelKey(comment.state)
                    : undefined;
                  return (
                    <div key={comment.id} className={styles.commentCard}>
                      <div className={styles.commentMeta}>
                        <span>
                          <strong>@{comment.author}</strong>
                          {comment.state
                            ? ` · ${stateKey ? t(stateKey) : comment.state}`
                            : ''}
                        </span>
                        {Number.isFinite(tsSec) && (
                          <span>{timeAgo(tsSec, now, language)}</span>
                        )}
                      </div>
                      <p className={styles.commentBody}>
                        {comment.bodyExcerpt}
                      </p>
                    </div>
                  );
                })}
              </>
            )}
          </div>
        )}
      </div>

      {decision.headSha && (
        <SubmitPrReviewDialog
          open={reviewDialogOpen}
          onOpenChange={setReviewDialogOpen}
          prNumber={pr.number}
          headSha={decision.headSha}
          onSubmitReview={(request) =>
            submitWorkspaceGitHubPrReview(
              client,
              workspaceCwd,
              pr.number,
              request,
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
          onActionCompleted={(outcome) =>
            handleAfterMutation(
              t(
                outcome.action === 'merged'
                  ? 'prDecision.actions.mergeCompleted'
                  : outcome.action === 'auto_merge_enabled'
                    ? 'prDecision.actions.autoMergeEnabled'
                    : 'prDecision.actions.autoMergeDisabled',
              ),
            )
          }
        />
      )}

      {dialogPr && (
        <DismissPrReviewDialog
          open={dismissDialogOpen}
          onOpenChange={setDismissDialogOpen}
          pr={dialogPr}
          prActions={dismissHandlers}
          onDismissed={(outcome) =>
            handleAfterMutation(
              t('prDecision.actions.dismissCompleted', {
                count: outcome.dismissedCount,
              }),
            )
          }
        />
      )}
    </section>
  );
}
