import { useWebShellCustomization } from '../../customization';
import type {
  DaemonBackgroundTurn,
  DaemonSessionArtifact,
} from '@qwen-code/sdk/daemon';
import {
  isArtifactContentReadBlocked,
  type WebShellSessionArtifact,
} from './session-artifact-contract';
import { sanitizeInsertText } from '../../hooks/useAtMentionSources';
import type { ACPToolCall, Message } from '../../adapters/types';
import {
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  FileXIcon,
  SquareArrowOutUpRightIcon,
} from 'lucide-react';
import { memo, useCallback, useMemo, useState, type ReactNode } from 'react';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { isExternalOpenUrl } from '../../utils/externalOpen';
import { requestToast } from '../ToastHost';
import { describeCron } from '../dialogs/scheduledTasksSchedule';
import {
  artifactDisplayName,
  formatArtifactSize,
  getArtifactImageMimeType,
  getArtifactTypeLabel,
  getImageMimeTypeFromPath,
  isSamePath,
  normalizeArtifactMimeType,
  stripWorkspacePath,
  workspaceFileName,
} from './artifactUtils';
import { useArtifactCardDownload } from './turn-output-snapshot-download';
import { LineStats, sumLineStats } from './LineStats';
import { ArtifactIcon } from './ArtifactIcon';
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context.js';
import {
  useArtifactWorkspaceTargetFromRuntime,
  type ArtifactWorkspaceActions,
} from './artifact-workspace-target.js';
import styles from './TurnOutputs.module.css';

export interface TurnOutputFileChange {
  path: string;
  status: 'created' | 'modified';
  toolCallId: string;
  isArtifact: boolean;
  additions?: number;
  deletions?: number;
  diffs: TurnOutputFileDiff[];
}

export interface TurnOutputFileDiff {
  oldText: string;
  newText: string;
  fileDiff?: string;
  fullContent?: boolean;
}

export interface TurnOutputScheduledTask {
  id: string;
  toolCallId: string;
  title: string;
  cron: string;
  prompt: string;
  recurring: boolean;
  durable: boolean;
  /**
   * True when created via `cron_create(durable: true)` with default unbound
   * `sessionMode` (not `'current'`). `qwen serve`'s keepalive adopts such
   * tasks into their own dedicated `scheduled_task` session shortly after
   * creation, so their runtime `sessionId` differs from the creating chat's
   * `sourceSessionId`.
   */
  unboundCreation?: boolean;
  workspaceId?: string;
  display?: string;
  liveStatus?: 'active' | 'paused';
}

export type TurnOutputKind = 'file' | 'artifact' | 'scheduled_task';

export const TURN_OUTPUT_KINDS: readonly TurnOutputKind[] = [
  'file',
  'artifact',
  'scheduled_task',
];

export const TURN_OUTPUT_VISIBLE_LIMIT = 3;

export function visibleTurnOutputs<T>(
  items: readonly T[],
  expanded: boolean,
): readonly T[] {
  return expanded ? items : items.slice(0, TURN_OUTPUT_VISIBLE_LIMIT);
}

export type TurnOutputOpenRequest = (
  | {
      id: string;
      kind: 'background_task';
      title: string;
      turnId: string;
      backgroundTurn: DaemonBackgroundTurn;
      workspaceCwd?: string;
    }
  | {
      id: 'review';
      kind: 'review';
      title: string;
      turnId: string;
      changes: readonly TurnOutputFileChange[];
      unfilteredChanges?: readonly TurnOutputFileChange[];
      selectedPath?: string;
      workspaceCwd?: string;
      workspaceId?: string;
    }
  | {
      id: 'image';
      kind: 'image';
      title: string;
      turnId: string;
      src: string;
      alt?: string;
      attachmentId?: string;
    }
  | {
      id: string;
      kind: 'attachment';
      silentUnavailable?: boolean;
      title: string;
      turnId: string;
      mimeType?: string;
      data?: Blob;
      text?: string;
      attachmentId?: string;
      workspacePath?: string;
      workspaceCwd?: string;
    }
  | {
      id: string;
      kind: 'artifact';
      title: string;
      turnId: string;
      artifactId: string;
      managedId?: string;
      artifact: WebShellSessionArtifact;
      workspaceCwd?: string;
      workspaceId?: string;
      previewContent?: string;
    }
  | {
      id: string;
      kind: 'scheduled_task';
      title: string;
      turnId: string;
      task: TurnOutputScheduledTask;
      workspaceCwd?: string;
      workspaceId?: string;
    }
  | {
      id: string;
      kind: 'subagent';
      title: string;
      turnId: string;
      tool: ACPToolCall;
      sessionId: string;
      workspaceCwd?: string;
    }
  | {
      id: string;
      kind: 'team';
      title: string;
      turnId: string;
      teamName: string;
      teamCreatedAt?: number;
      toolCallId?: string;
      workspaceCwd?: string;
    }
  | {
      id: string;
      kind: 'swarm';
      title: string;
      turnId: string;
      swarmId: string;
      swarmTab?: import('../swarm/swarm-types').SwarmPanelTab;
      createdAt?: number;
      toolCallId?: string;
      workspaceCwd?: string;
    }
) & {
  /** Session whose transcript produced this output. */
  sourceSessionId?: string;
};

export type ArtifactFilter = (
  artifact: WebShellSessionArtifact,
  context: { turnId: string; sourceSessionId?: string },
) => boolean;

interface TurnOutputsProps {
  omittedArtifacts?: Message['omittedArtifacts'];
  sourceSessionId?: string;
  turnId: string;
  changes: readonly TurnOutputFileChange[];
  artifacts: readonly WebShellSessionArtifact[];
  scheduledTasks: readonly TurnOutputScheduledTask[];
  workspaceCwd?: string;
  onOpenRequest?: (request: TurnOutputOpenRequest) => void;
  onReviewChanges: (
    changes: readonly TurnOutputFileChange[],
    selectedPath?: string,
  ) => void;
  onOpenArtifact?: (artifactId: string, previewContent?: string) => void;
  onEditArtifact?: (path: string) => void;
  onArtifactUnavailable?: (source: WebShellSessionArtifact) => void;
  onDownloadArtifact?: (artifact: WebShellSessionArtifact) => Promise<void>;
  onOpenScheduledTask: (task: TurnOutputScheduledTask) => void;
  onError?: (error: unknown, fallback: string) => void;
}

function TurnOutputsComponent({
  turnId,
  changes,
  artifacts: allArtifacts,
  omittedArtifacts,
  sourceSessionId,
  scheduledTasks,
  workspaceCwd,
  onOpenRequest,
  onReviewChanges,
  onOpenArtifact,
  onEditArtifact,
  onArtifactUnavailable,
  onDownloadArtifact,
  onOpenScheduledTask,
  onError,
}: TurnOutputsProps) {
  const { t } = useI18n();
  const { filterArtifact } = useWebShellCustomization();
  const artifacts = useMemo(() => {
    if (!filterArtifact) return allArtifacts;
    const context = { turnId, sourceSessionId };
    const filtered: WebShellSessionArtifact[] = [];
    for (const artifact of allArtifacts) {
      const keepPrimary = filterArtifact(artifact, context);
      if (keepPrimary) {
        if (
          artifact.linkedSource?.artifact &&
          !filterArtifact(artifact.linkedSource.artifact, context)
        ) {
          const { linkedSource: _dropped, ...standalone } = artifact;
          filtered.push(standalone);
        } else {
          filtered.push(artifact);
        }
      } else if (
        artifact.linkedSource?.artifact &&
        filterArtifact(artifact.linkedSource.artifact, context)
      ) {
        filtered.push(artifact.linkedSource.artifact);
      }
    }
    return filtered;
  }, [allArtifacts, filterArtifact, turnId, sourceSessionId]);
  const workspace = useOptionalWorkspaceRuntime();
  const workspaceTarget = useArtifactWorkspaceTargetFromRuntime(
    workspace,
    workspace?.actions,
    workspaceCwd,
  );
  const workspaceActions = workspaceTarget?.actions;
  const workspaceId = workspaceTarget?.workspaceId;
  const [showAllChanges, setShowAllChanges] = useState(false);
  const [showAllArtifacts, setShowAllArtifacts] = useState(false);
  const openArtifact = useCallback(
    (artifact: WebShellSessionArtifact) => {
      const previewContent = getArtifactPreviewContent(
        artifact,
        changes,
        workspaceCwd,
      );
      if (onOpenRequest) {
        onOpenRequest({
          id: `artifact:${artifact.id}`,
          kind: 'artifact',
          title: getTurnArtifactDisplayName(artifact),
          turnId,
          artifactId: artifact.id,
          ...(artifact.managedId ? { managedId: artifact.managedId } : {}),
          artifact,
          ...(workspaceCwd ? { workspaceCwd } : {}),
          ...(workspaceId ? { workspaceId } : {}),
          ...(previewContent !== undefined ? { previewContent } : {}),
        });
        return;
      }
      onOpenArtifact?.(artifact.id, previewContent);
    },
    [changes, onOpenArtifact, onOpenRequest, turnId, workspaceCwd, workspaceId],
  );
  if (
    changes.length === 0 &&
    artifacts.length === 0 &&
    !omittedArtifacts?.length &&
    scheduledTasks.length === 0
  ) {
    return null;
  }
  const visibleChanges = visibleTurnOutputs(changes, showAllChanges);
  const remainingChanges = changes.length - TURN_OUTPUT_VISIBLE_LIMIT;
  const visibleArtifacts = visibleTurnOutputs(artifacts, showAllArtifacts);
  const remainingArtifacts = artifacts.length - TURN_OUTPUT_VISIBLE_LIMIT;
  const totals = sumLineStats(changes);
  const openReview = (selectedPath?: string) => {
    if (onOpenRequest) {
      onOpenRequest({
        id: 'review',
        kind: 'review',
        title: t('turnOutputs.review'),
        turnId,
        changes,
        ...(workspaceCwd ? { workspaceCwd } : {}),
        ...(workspaceTarget?.workspaceId
          ? { workspaceId: workspaceTarget.workspaceId }
          : {}),
        ...(selectedPath ? { selectedPath } : {}),
      });
      return;
    }
    onReviewChanges(changes, selectedPath);
  };
  const openScheduledTask = (task: TurnOutputScheduledTask) => {
    if (onOpenRequest) {
      onOpenRequest({
        id: `scheduled-task:${task.toolCallId}`,
        kind: 'scheduled_task',
        title: t('scheduledTasks.title'),
        turnId,
        task: workspaceTarget?.workspaceId
          ? { ...task, workspaceId: workspaceTarget.workspaceId }
          : task,
        ...(workspaceCwd ? { workspaceCwd } : {}),
        ...(workspaceTarget?.workspaceId
          ? { workspaceId: workspaceTarget.workspaceId }
          : {}),
      });
      return;
    }
    onOpenScheduledTask(task);
  };

  return (
    <div className={styles.root}>
      {changes.length > 0 && (
        <div className={styles.card}>
          <div className={styles.summary}>
            <span className={styles.icon} aria-hidden="true">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                focusable="false"
                className={styles.iconSvg}
              >
                <rect
                  x="3"
                  y="3"
                  width="18"
                  height="18"
                  rx="2"
                  stroke="currentColor"
                  strokeWidth="1.6"
                />
                <path
                  d="M9 9.5h6M12 6.5v6"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                />
                <path
                  d="M9 16h6"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                />
              </svg>
            </span>
            <div
              className={[
                styles.reviewSummary,
                totals ? styles.reviewSummaryWithStats : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              <div className={styles.title}>
                {t('turnOutputs.filesEdited', { count: changes.length })}
              </div>
              <div className={styles.reviewMeta}>
                <LineStats
                  additions={totals?.additions}
                  deletions={totals?.deletions}
                  className={styles.lineStats}
                  additionsClassName={styles.additions}
                  deletionsClassName={styles.deletions}
                />
                <button
                  type="button"
                  className={styles.linkButton}
                  onClick={() => openReview()}
                >
                  {t('turnOutputs.viewChanges')} ↗
                </button>
              </div>
            </div>
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.reviewButton}
                onClick={() => openReview()}
              >
                {t('turnOutputs.review')}
              </button>
            </div>
          </div>

          <div className={styles.list}>
            {visibleChanges.map((change) => (
              <button
                type="button"
                key={`${change.toolCallId}:${change.path}`}
                className={styles.fileRow}
                onClick={() => openReview(change.path)}
                title={change.path}
              >
                <span className={styles.path}>
                  {displayPath(change.path, workspaceCwd)}
                </span>
                <LineStats
                  additions={change.additions}
                  deletions={change.deletions}
                  className={styles.lineStats}
                  additionsClassName={styles.additions}
                  deletionsClassName={styles.deletions}
                />
              </button>
            ))}
            {remainingChanges > 0 && (
              <button
                type="button"
                className={styles.showMoreButton}
                onClick={() => setShowAllChanges((value) => !value)}
              >
                <span>
                  {showAllChanges
                    ? t('turnOutputs.collapseFiles')
                    : t('turnOutputs.showMoreFiles', {
                        count: remainingChanges,
                      })}
                </span>
                <ChevronIcon open={showAllChanges} />
              </button>
            )}
          </div>
        </div>
      )}

      {omittedArtifacts?.map(({ title, artifactId, reason }) => (
        <div
          key={`omitted:${artifactId}`}
          className={styles.card}
          role="group"
          aria-disabled="true"
        >
          <div className={styles.summary}>
            <span className={styles.icon}>
              <FileXIcon aria-hidden="true" size={18} />
            </span>
            <span className={styles.artifactTitle} title={title}>
              {title}
            </span>
            <span className="text-xs text-muted-foreground">
              {t(`portable.${reason}`)}
            </span>
          </div>
        </div>
      ))}
      {visibleArtifacts.map((artifact) => {
        const externalUrl = getArtifactExternalUrl(artifact);
        return (
          <ArtifactCard
            key={artifact.id}
            artifact={artifact}
            turnId={turnId}
            sourceSessionId={sourceSessionId}
            workspaceCwd={workspaceCwd}
            externalUrl={externalUrl}
            workspaceActions={workspaceActions}
            onOpenArtifact={
              onOpenRequest || onOpenArtifact ? openArtifact : undefined
            }
            onEditArtifact={onEditArtifact}
            onArtifactUnavailable={onArtifactUnavailable}
            onDownloadArtifact={onDownloadArtifact}
            onError={onError}
          />
        );
      })}
      {remainingArtifacts > 0 && (
        <button
          type="button"
          className={styles.showMoreButton}
          onClick={() => setShowAllArtifacts((value) => !value)}
        >
          <span>
            {showAllArtifacts
              ? t('turnOutputs.collapseArtifacts')
              : t('turnOutputs.showMoreArtifacts', {
                  count: remainingArtifacts,
                })}
          </span>
          <ChevronIcon open={showAllArtifacts} />
        </button>
      )}

      {scheduledTasks.map((task) => (
        <ScheduledTaskCard
          key={task.toolCallId}
          task={task}
          scheduleLabel={describeCron(task.cron, t)}
          onOpen={() => openScheduledTask(task)}
        />
      ))}
    </div>
  );
}

function isArtifactPath(path: string | undefined): path is string {
  return Boolean(
    path &&
      path === path.trim() &&
      !/[\\:\p{Cc}]/u.test(path) &&
      sanitizeInsertText(path) === path &&
      path.split('/').every((part) => part && part !== '.' && part !== '..'),
  );
}

export function renderArtifactEditButton(
  artifact: WebShellSessionArtifact,
  sessionId: string | undefined,
  onEdit: (path: string) => void,
  t: (key: string) => string,
) {
  const link = artifact.linkedSource;
  const source = link ? link.artifact : artifact;
  const path = source?.workspacePath;
  if (
    !sessionId ||
    (artifact.sessionId !== undefined && artifact.sessionId !== sessionId) ||
    source?.storage !== 'workspace' ||
    source.sessionId !== artifact.sessionId ||
    source.kind === 'link' ||
    !canOpenWorkspaceArtifact(source) ||
    isArtifactContentReadBlocked(source) ||
    !isArtifactPath(path) ||
    (link &&
      (link.state === 'missing' ||
        link.sourceArtifactId !== source.id ||
        link.workspacePath !== path))
  )
    return null;
  const label = t(
    link ? 'turnOutputs.editCurrentSource' : 'turnOutputs.continueEditing',
  );
  return (
    <button
      type="button"
      className={styles.reviewButton}
      title={`${label}: ${path}`}
      onClick={() => onEdit(path)}
    >
      {label}
    </button>
  );
}

interface ArtifactCardProps {
  artifact: WebShellSessionArtifact;
  turnId: string;
  sourceSessionId?: string;
  workspaceCwd?: string;
  externalUrl?: string;
  workspaceActions?: ArtifactWorkspaceActions;
  onOpenArtifact?: (artifact: WebShellSessionArtifact) => void;
  onEditArtifact?: (path: string) => void;
  onArtifactUnavailable?: (source: WebShellSessionArtifact) => void;
  onDownloadArtifact?: (artifact: WebShellSessionArtifact) => Promise<void>;
  onError?: (error: unknown, fallback: string) => void;
}

const ArtifactCard = /* @__PURE__ */ memo(function ArtifactCard({
  artifact,
  turnId,
  sourceSessionId,
  workspaceCwd,
  externalUrl,
  workspaceActions,
  onOpenArtifact,
  onEditArtifact,
  onArtifactUnavailable,
  onDownloadArtifact,
  onError,
}: ArtifactCardProps) {
  const { t } = useI18n();
  const { artifact: artifactCustomization, hostOwnsArtifactPreview = false } =
    useWebShellCustomization();
  const renderActions = artifactCustomization?.renderActions;
  const resolveMeta = artifactCustomization?.resolveMeta;
  const onHostArtifactClick = artifactCustomization?.onClick;
  const resolvedMeta = useMemo(
    () => resolveMeta?.(artifact, { turnId, sourceSessionId }) ?? undefined,
    [artifact, resolveMeta, sourceSessionId, turnId],
  );
  const openExternalLink = useExternalLinkOpener();
  const { downloadable, downloading, handleDownload, sourceState } =
    useArtifactCardDownload({
      artifact,
      sourceSessionId,
      workspaceCwd,
      workspaceActions,
      onDownloadArtifact,
      onArtifactUnavailable,
      t,
      onError,
    });
  const linkedSource = artifact.linkedSource;
  const linkedSourceArtifact = linkedSource?.artifact;
  const size = formatArtifactSize(
    linkedSource ? linkedSourceArtifact?.sizeBytes : artifact.sizeBytes,
  );
  const blockedReason = getWorkspaceArtifactOpenBlockReason(artifact, t);
  const displayName =
    resolvedMeta?.title?.trim() || getTurnArtifactDisplayName(artifact);
  const hostClickable = resolvedMeta?.clickable;
  const canOpenInternal =
    hostClickable !== false &&
    !externalUrl &&
    Boolean(onOpenArtifact || onHostArtifactClick) &&
    canOpenWorkspaceArtifact(artifact);
  const canOpen =
    hostClickable !== false && (Boolean(externalUrl) || canOpenInternal);
  const handleOpen = useCallback(() => {
    if (hostClickable === false) return;
    if (onHostArtifactClick?.(artifact, { turnId, sourceSessionId }) === true) {
      return;
    }
    if (externalUrl) {
      if (
        !openExternalLink(undefined, externalUrl) &&
        typeof window !== 'undefined'
      ) {
        window.open(externalUrl, '_blank', 'noopener,noreferrer');
      }
      return;
    }
    if (canOpenInternal) {
      onOpenArtifact?.(artifact);
    }
  }, [
    artifact,
    canOpenInternal,
    externalUrl,
    hostClickable,
    onHostArtifactClick,
    onOpenArtifact,
    openExternalLink,
    sourceSessionId,
    turnId,
  ]);
  const openIcon = (
    <SquareArrowOutUpRightIcon size={16} strokeWidth={1.8} aria-hidden="true" />
  );
  // Rendered artifacts (HTML, Markdown, images) open straight into a rendered
  // preview tab, so label the action Preview rather than the generic Open.
  // External-URL artifacts only show metadata and an Open link in the panel,
  // so they keep Open even when their kind would otherwise render. Managed
  // artifacts have no content in the default panel (metadata only), so they
  // keep Open too unless an embedding host claims the preview. A published
  // artifact only promises Preview when it is a saved web-preview snapshot;
  // a live web-preview tab additionally needs the webPreview panel and a URL
  // parseWebPreviewUrl accepts, which the card cannot verify, so every other
  // publication keeps Open rather than risk promising a metadata-only view.
  const rendered =
    isRenderedArtifact(artifact) &&
    artifact.storage !== 'external_url' &&
    (artifact.storage !== 'managed' || hostOwnsArtifactPreview) &&
    (artifact.storage !== 'published' ||
      artifact.metadata?.['artifactType'] === 'web_preview_snapshot');
  const sourceNotice =
    linkedSource &&
    (sourceState === 'missing'
      ? t('turnOutputs.sourceMissing')
      : !downloadable
        ? t('turnOutputs.sourceUnavailable')
        : sourceState === 'changed'
          ? t('turnOutputs.sourceChanged')
          : t('turnOutputs.sourceCurrent'));
  const missingDownloadReason =
    linkedSource && !downloadable
      ? sourceState === 'missing'
        ? t('turnOutputs.downloadSourceMissing', {
            path: linkedSource.workspacePath,
          })
        : t('turnOutputs.sourceUnavailable')
      : undefined;
  const downloadTitle =
    sourceState === 'changed'
      ? t('turnOutputs.downloadSourceChanged', { name: displayName })
      : `${t('common.download')} ${displayName}`;
  const downloadLabel = downloading
    ? t('common.downloading')
    : sourceState === 'changed'
      ? t('turnOutputs.downloadCurrentSource')
      : t('common.download');
  const defaultDownloadAction = downloadable ? (
    <button
      type="button"
      className={styles.reviewButton}
      onClick={() => void handleDownload()}
      title={downloadTitle}
      disabled={downloading}
    >
      <DownloadIcon size={16} strokeWidth={1.8} aria-hidden="true" />
      {downloadLabel}
    </button>
  ) : missingDownloadReason ? (
    <span className={styles.openButtonWrapper} title={missingDownloadReason}>
      <button
        type="button"
        className={styles.reviewButton}
        disabled
        aria-label={`${t('common.download')} ${displayName} — ${missingDownloadReason}`}
      >
        <DownloadIcon size={16} strokeWidth={1.8} aria-hidden="true" />
        {t('common.download')}
      </button>
    </span>
  ) : null;
  const defaultOpenAction =
    hostClickable === false ||
    (!externalUrl && !canOpenInternal && !blockedReason) ? null : (
      <span
        className={styles.openButtonWrapper}
        title={blockedReason ?? displayName}
      >
        {externalUrl ? (
          <a
            className={styles.reviewButton}
            href={externalUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => {
              if (
                onHostArtifactClick?.(artifact, { turnId, sourceSessionId }) ===
                true
              ) {
                event.preventDefault();
                return;
              }
              openExternalLink(event, externalUrl);
            }}
          >
            {openIcon}
            {t('common.open')}
          </a>
        ) : (
          <button
            type="button"
            className={styles.reviewButton}
            onClick={canOpenInternal ? handleOpen : undefined}
            disabled={!canOpenInternal}
          >
            {rendered ? (
              <EyeIcon size={16} strokeWidth={1.8} aria-hidden="true" />
            ) : (
              openIcon
            )}
            {t(rendered ? 'turnOutputs.preview' : 'common.open')}
          </button>
        )}
      </span>
    );
  const description =
    linkedSourceArtifact?.description?.trim() || artifact.description?.trim();
  const source = linkedSource ? linkedSourceArtifact : artifact;
  const path = source?.workspacePath;
  const copyAction =
    source?.storage === 'workspace' &&
    canOpenWorkspaceArtifact(source) &&
    !isArtifactContentReadBlocked(source) &&
    (!linkedSource ||
      (downloadable &&
        linkedSource.state !== 'missing' &&
        linkedSource.sourceArtifactId === source.id &&
        linkedSource.workspacePath === path)) &&
    isArtifactPath(path) ? (
      <button
        type="button"
        className={styles.reviewButton}
        aria-label={`${t('sidebar.copyWorkspacePath')}: ${path}`}
        title={`${t('sidebar.copyWorkspacePath')}: ${path}`}
        onClick={({ currentTarget }) => {
          const scope = currentTarget.closest('[data-web-shell-root]');
          void writeClipboardText(path).then(
            () => requestToast('success', t('code.copied'), scope),
            () =>
              requestToast(
                'error',
                t('sidebar.copyWorkspacePathFailed'),
                scope,
              ),
          );
        }}
      >
        <CopyIcon size={16} strokeWidth={1.8} aria-hidden="true" />
      </button>
    ) : null;
  const editAction =
    onEditArtifact && downloadable && workspaceActions
      ? renderArtifactEditButton(artifact, sourceSessionId, onEditArtifact, t)
      : null;
  const defaultActions = (
    <>
      {defaultDownloadAction}
      {defaultOpenAction}
      {copyAction}
      {editAction}
    </>
  );
  let actionsContent: ReactNode;
  if (renderActions) {
    actionsContent = renderActions({
      artifact,
      turnId,
      sourceSessionId,
      workspaceCwd,
      canOpen,
      openBlockedReason: blockedReason,
      isPreview: rendered,
      externalUrl,
      canDownload: downloadable,
      isDownloading: downloading,
      open: canOpen ? handleOpen : undefined,
      download: downloadable ? handleDownload : undefined,
      defaultDownloadAction,
      defaultOpenAction,
      defaultCopyAction: copyAction,
      defaultEditAction: editAction,
      defaultActions,
    });
  }
  if (actionsContent === undefined) {
    actionsContent =
      defaultDownloadAction || defaultOpenAction || copyAction || editAction
        ? defaultActions
        : null;
  }
  const showActions =
    actionsContent !== null &&
    actionsContent !== undefined &&
    actionsContent !== false;
  return (
    <div className={styles.card}>
      <div
        className={[
          styles.summary,
          styles.artifactSummary,
          showActions ? '' : styles.artifactSummaryNoActions,
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <span className={styles.icon} aria-hidden="true">
          <ArtifactIcon
            artifact={linkedSourceArtifact ?? artifact}
            iconKey={resolvedMeta?.iconKey}
            className={styles.iconSvg}
          />
        </span>
        <div className={styles.artifactInfo}>
          <div className={`${styles.title} ${styles.artifactTitle}`}>
            {displayName}
          </div>
          {description &&
            description !== displayName &&
            description !== resolvedMeta?.subtitle && (
              <div className={styles.artifactDescription} title={description}>
                {description}
              </div>
            )}
          <div className={styles.artifactMeta}>
            {[
              resolvedMeta?.badge ||
                (linkedSource
                  ? linkedSourceArtifact
                    ? getArtifactTypeLabel(linkedSourceArtifact)
                    : 'HTML'
                  : artifact.metadata?.['artifactType'] ===
                      'web_preview_snapshot'
                    ? t('webPreview.saved')
                    : getArtifactTypeLabel(artifact)),
              !resolvedMeta?.badge && linkedSource && t('webPreview.saved'),
              !resolvedMeta?.badge &&
                (linkedSourceArtifact?.role ?? artifact.role) === 'reference' &&
                t('turnOutputs.artifactReference'),
              resolvedMeta?.subtitle,
              size,
              !linkedSource &&
                artifact.status === 'changed' &&
                t('turnOutputs.artifactChanged'),
              (linkedSourceArtifact?.contentStatus ??
                artifact.contentStatus) === 'oversized' &&
                t('turnOutputs.artifactOversized'),
              !linkedSource &&
                artifact.contentStatus === 'unavailable' &&
                t('turnOutputs.artifactContentUnavailable'),
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
          {sourceNotice && (
            <div className={styles.sourceNotice}>{sourceNotice}</div>
          )}
        </div>
        {showActions && <div className={styles.actions}>{actionsContent}</div>}
      </div>
    </div>
  );
});

function ScheduledTaskCard({
  task,
  scheduleLabel,
  onOpen,
}: {
  task: TurnOutputScheduledTask;
  scheduleLabel: string;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const statusLabel =
    task.liveStatus === 'active'
      ? t('environment.scheduledTasks.statusActive')
      : task.liveStatus === 'paused'
        ? t('environment.scheduledTasks.statusPaused')
        : null;
  return (
    <div className={styles.card} data-scheduled-task-status={task.liveStatus}>
      <div className={styles.summary}>
        <span className={styles.icon} aria-hidden="true">
          <ClockIcon />
        </span>
        <div className={styles.artifactInfo}>
          <div className={styles.title}>{task.title}</div>
          <div className={styles.artifactMeta}>
            {[
              scheduleLabel,
              task.recurring
                ? t('scheduledTasks.repeats')
                : t('scheduledTasks.runsOnce'),
              statusLabel,
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.reviewButton}
            onClick={onOpen}
            title={task.title}
          >
            {t('common.open')}
          </button>
        </div>
      </div>
    </div>
  );
}

function ClockIcon() {
  return (
    <svg
      className={styles.iconSvg}
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
      aria-hidden="true"
    >
      <rect
        x="4"
        y="4"
        width="16"
        height="16"
        rx="3"
        stroke="currentColor"
        strokeWidth="1.8"
      />
      <path
        d="M12 8v4l3 2"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      className={[styles.chevronIcon, open ? styles.chevronIconOpen : '']
        .filter(Boolean)
        .join(' ')}
      viewBox="0 0 16 16"
      fill="none"
      focusable="false"
      aria-hidden="true"
    >
      <path
        d="m4 6 4 4 4-4"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export const TurnOutputs = /* @__PURE__ */ memo(TurnOutputsComponent);

export function getArtifactPreviewContent(
  artifact: DaemonSessionArtifact,
  changes: readonly TurnOutputFileChange[],
  workspaceCwd?: string,
) {
  if (!isRenderedArtifact(artifact) || !artifact.workspacePath) {
    return undefined;
  }
  const change = changes.find((item) =>
    isSamePath(item.path, artifact.workspacePath, workspaceCwd),
  );
  if (!change) return undefined;
  return getFileChangePreviewContent(change);
}

export function getFileChangePreviewContent(change: TurnOutputFileChange) {
  for (let index = change.diffs.length - 1; index >= 0; index--) {
    const diff = change.diffs[index];
    if (diff?.fullContent) return diff.newText;
  }
  return undefined;
}

function isRenderedArtifact(artifact: DaemonSessionArtifact) {
  const path = artifact.workspacePath?.toLowerCase() ?? '';
  // Match the panel's predicates for the relabelled kinds (HTML, Markdown,
  // images): normalise mime parameters (text/html; charset=utf-8) and honour
  // image/* mime even when the path has no extension. PDF/DOCX/XLSX are
  // rendered by the panel through their own viewers but keep "Open" here.
  const mimeType = normalizeArtifactMimeType(artifact.mimeType);
  return (
    artifact.kind === 'html' ||
    isRenderedFilePath(path) ||
    mimeType === 'text/html' ||
    mimeType === 'text/markdown' ||
    Boolean(getArtifactImageMimeType(artifact))
  );
}

export function isRenderedFilePath(value: string) {
  const path = value.toLowerCase();
  return (
    path.endsWith('.html') ||
    path.endsWith('.htm') ||
    path.endsWith('.md') ||
    path.endsWith('.markdown') ||
    getImageMimeTypeFromPath(path) !== undefined
  );
}

export function isDownloadableReviewFilePath(value: string) {
  return /\.(?:html?|md|markdown)$/i.test(value);
}

export function canOpenWorkspaceArtifact(
  artifact: DaemonSessionArtifact,
): boolean {
  if (artifact.storage !== 'workspace') {
    return true;
  }
  return artifact.status === 'available' || artifact.status === 'changed';
}

/**
 * Link artifacts are entries to a resource, so their card opens the address in
 * a new page instead of the side panel. Only a URL the shell may hand to the
 * external opener qualifies, and published deliveries stay with the panel's
 * live preview (`handleTurnOutputOpen`).
 */
export function getArtifactExternalUrl(
  artifact: DaemonSessionArtifact,
): string | undefined {
  if (artifact.kind !== 'link' || artifact.storage === 'published') {
    return undefined;
  }
  const url = artifact.url?.trim();
  return isExternalOpenUrl(url) ? url : undefined;
}

export function getWorkspaceArtifactOpenBlockReason(
  artifact: DaemonSessionArtifact,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string | undefined {
  if (canOpenWorkspaceArtifact(artifact)) {
    return undefined;
  }
  return artifact.workspacePath
    ? t('turnOutputs.artifactUnavailable', { path: artifact.workspacePath })
    : t('turnOutputs.artifactMissing');
}

function getTurnArtifactDisplayName(artifact: WebShellSessionArtifact): string {
  if (artifact.linkedSource) {
    if (artifact.linkedSource.artifact) {
      return artifactDisplayName(artifact.linkedSource.artifact);
    }
    const filename = workspaceFileName(artifact.linkedSource.workspacePath);
    if (filename) return filename;
  }
  return artifactDisplayName(artifact);
}

export function displayPath(path: string, workspaceCwd?: string) {
  return stripWorkspacePath(path, workspaceCwd);
}
