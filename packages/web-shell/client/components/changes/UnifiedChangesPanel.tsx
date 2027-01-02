/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { ChevronRightIcon, RefreshCwIcon } from 'lucide-react';
import type { DaemonDiffHunk } from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { sanitizeControlChars } from '../messages/toolFormatting';
import { LineStats } from '../artifacts/LineStats';
import { useChangeOverview } from '../artifacts/useChangeOverview';
import type {
  ChangeOverviewFile,
  ChangeOverviewUnit,
} from '../artifacts/change-overview';
import { GitDiffHunks } from './GitDiffHunks';
import { ChangesLensSlot } from '../../plugins/ChangesSlots';
import {
  buildChangesScopes,
  getInitialChangesScope,
  resolveSelectedChangesScope,
  type ChangesScopeItem,
} from './unified-changes-scopes';
import styles from './UnifiedChangesPanel.module.css';

function scopeLabel(
  scope: ChangesScopeItem,
  uncommittedLabel: string,
  turnLabel: string,
): string {
  switch (scope.kind) {
    case 'uncommitted':
      return uncommittedLabel;
    case 'turn':
      return turnLabel;
    case 'pr':
      return scope.title;
    case 'commit':
      return scope.shortSha;
  }
}

function unavailableMessageKey(
  unit: Extract<ChangeOverviewUnit, { kind: 'pr' }>,
): string {
  switch (unit.unavailableCause) {
    case 'cli':
      return 'changeOverview.prUnavailableCli';
    case 'route':
      return 'changeOverview.prUnavailableRoute';
    default:
      return 'changeOverview.prUnavailable';
  }
}

function UncommittedFileRow({
  workspaceCwd,
  gitCwd,
  sessionId,
  file,
  refreshGeneration,
  onPreviewPath,
}: {
  workspaceCwd: string;
  gitCwd?: string;
  sessionId?: string;
  file: ChangeOverviewFile;
  refreshGeneration: number;
  onPreviewPath?: (path: string) => void;
}) {
  const { t } = useI18n();
  const { client } = useWorkspace();
  const [expanded, setExpanded] = useState(false);
  const [hunks, setHunks] = useState<DaemonDiffHunk[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);
  const lastGenerationRef = useRef(refreshGeneration);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
    };
  }, []);

  const loadHunks = useCallback(() => {
    if (file.isBinary) return;
    const reqId = ++requestIdRef.current;
    setLoading(true);
    setError(false);
    client
      .workspaceByCwd(workspaceCwd)
      .workspaceGitDiffFile(file.path, file.oldPath, gitCwd, sessionId)
      .then((result) => {
        if (!mountedRef.current || requestIdRef.current !== reqId) return;
        setHunks(result.hunks);
        setTruncated(result.truncated === true);
      })
      .catch(() => {
        if (!mountedRef.current || requestIdRef.current !== reqId) return;
        setError(true);
      })
      .finally(() => {
        if (!mountedRef.current || requestIdRef.current !== reqId) return;
        setLoading(false);
      });
  }, [
    client,
    workspaceCwd,
    file.path,
    file.oldPath,
    file.isBinary,
    gitCwd,
    sessionId,
  ]);

  useEffect(() => {
    if (lastGenerationRef.current === refreshGeneration) return;
    lastGenerationRef.current = refreshGeneration;
    requestIdRef.current += 1;
    setHunks(null);
    setTruncated(false);
    setError(false);
    setLoading(false);
    if (expanded && !file.isBinary) {
      loadHunks();
    }
  }, [refreshGeneration, expanded, file.isBinary, loadHunks]);

  const toggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && hunks === null && !loading && !file.isBinary) {
      loadHunks();
    }
  };

  const displayName = sanitizeControlChars(file.path);
  const displayOldName = file.oldPath
    ? sanitizeControlChars(file.oldPath)
    : undefined;
  const labelPath = displayOldName
    ? `${displayOldName} → ${displayName}`
    : displayName;

  return (
    <div className={styles.fileItem}>
      <div className={styles.expandableHeader}>
        <button
          type="button"
          className={styles.expandToggle}
          onClick={toggle}
          aria-expanded={expanded}
          aria-label={t(expanded ? 'gitDiff.collapse' : 'gitDiff.expand', {
            path: labelPath,
          })}
        >
          <ChevronRightIcon
            size={14}
            className={`${styles.fileChevron} ${
              expanded ? styles.fileChevronOpen : ''
            }`}
            aria-hidden="true"
          />
          <span className={styles.filePath} title={labelPath}>
            {displayOldName ? (
              <>
                <span className={styles.fileOldPath}>{displayOldName}</span>
                {' → '}
              </>
            ) : null}
            {displayName}
          </span>
          {file.isUntracked && (
            <span className={styles.fileTag}>{t('gitDiff.untracked')}</span>
          )}
          {file.isDeleted && (
            <span className={styles.fileTag}>{t('gitDiff.deleted')}</span>
          )}
          {file.isBinary ? (
            <span className={styles.fileBinary}>~</span>
          ) : (
            <LineStats
              additions={file.additions}
              deletions={file.deletions}
              className={`${styles.lineStats} ${styles.fileStats}`}
              additionsClassName={styles.additions}
              deletionsClassName={styles.deletions}
            />
          )}
        </button>
        {onPreviewPath && !file.isDeleted && (
          <button
            type="button"
            className={styles.previewButton}
            onClick={() => onPreviewPath(file.path)}
            title={`${t('turnOutputs.preview')} ${displayName}`}
          >
            {t('turnOutputs.preview')}
          </button>
        )}
      </div>
      {expanded && (
        <div className={styles.diffBody}>
          {file.isBinary ? (
            <div className={styles.diffPlaceholder}>{t('gitDiff.binary')}</div>
          ) : loading ? (
            <div className={styles.diffPlaceholder}>{t('gitDiff.loading')}</div>
          ) : error ? (
            <div className={styles.diffPlaceholder}>
              {t('gitDiff.fileError')}
            </div>
          ) : hunks && hunks.length > 0 ? (
            <>
              <GitDiffHunks
                hunks={hunks}
                path={file.path}
                workspaceCwd={workspaceCwd}
              />
              {truncated && (
                <div className={styles.diffPlaceholder} role="note">
                  {t('gitDiff.truncated')}
                </div>
              )}
            </>
          ) : (
            <div className={styles.diffPlaceholder}>{t('gitDiff.noDiff')}</div>
          )}
        </div>
      )}
    </div>
  );
}

export interface UnifiedChangesPanelProps {
  workspaceCwd?: string;
  sessionId?: string;
  gitOverviewEnabled: boolean;
  turnChangesCount: number;
  initialScope?: 'turn' | 'uncommitted';
  scopeRequestId?: number;
  renderTurnChanges: () => ReactNode;
  onOpenFilePreviewPath?: (path: string) => void;
  /** Verifies the workspace root is the git root before mapping git paths. */
  probeWorkspaceGitRoot?: () => Promise<boolean>;
}

export function UnifiedChangesPanel({
  workspaceCwd,
  sessionId,
  gitOverviewEnabled,
  turnChangesCount,
  initialScope,
  scopeRequestId,
  renderTurnChanges,
  onOpenFilePreviewPath,
  probeWorkspaceGitRoot,
}: UnifiedChangesPanelProps) {
  const { t, isRtl } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const hasTurnChanges = turnChangesCount > 0;
  const gitActive = gitOverviewEnabled && Boolean(workspaceCwd);

  const {
    gitAvailable,
    loadFailed,
    loading,
    units,
    commitsTruncated,
    gitCwd,
    refresh,
    refreshGeneration,
  } = useChangeOverview(workspaceCwd ?? '', sessionId, gitActive);

  const [selectedId, setSelectedId] = useState<string>(
    () =>
      initialScope ??
      getInitialChangesScope(initialScope, gitActive, hasTurnChanges),
  );
  const lastScopeRequestIdRef = useRef(scopeRequestId);
  useEffect(() => {
    if (
      scopeRequestId !== undefined &&
      scopeRequestId !== lastScopeRequestIdRef.current
    ) {
      lastScopeRequestIdRef.current = scopeRequestId;
      if (initialScope) {
        setSelectedId(
          initialScope ??
            getInitialChangesScope(initialScope, gitActive, hasTurnChanges),
        );
      }
    }
  }, [scopeRequestId, initialScope, gitActive, hasTurnChanges]);

  const scopes = useMemo(
    () =>
      buildChangesScopes({
        gitOverviewEnabled: gitActive,
        gitAvailable,
        units,
        turnChangesCount,
      }),
    [gitActive, gitAvailable, units, turnChangesCount],
  );

  const activeScopeId = useMemo(
    () =>
      resolveSelectedChangesScope({
        scopes,
        selectedId,
        gitOverviewEnabled: gitActive,
        gitAvailable,
        loading,
        loadFailed,
        hasTurnChanges,
      }),
    [
      scopes,
      selectedId,
      gitActive,
      gitAvailable,
      loading,
      loadFailed,
      hasTurnChanges,
    ],
  );

  const selectedScope = useMemo(
    () => scopes.find((scope) => scope.id === activeScopeId),
    [scopes, activeScopeId],
  );
  const [lensFilterPaths, setLensFilterPaths] =
    useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    setLensFilterPaths(null);
  }, [activeScopeId, gitCwd, sessionId, workspaceCwd]);

  // Show the header bar whenever git delivery units are active, except on a
  // confirmed non-git workspace that has turn edits (seamless turn-only view).
  const isConfirmedNonGitWithTurn =
    gitActive && !loading && !loadFailed && !gitAvailable && hasTurnChanges;
  const showHeaderBar = gitActive && !isConfirmedNonGitWithTurn;
  const hasTabs =
    showHeaderBar && gitAvailable && units.length > 0 && scopes.length > 0;

  // Roving tabindex: Arrow/Home/End move focus and selection together.
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const handleTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const forwardKey = isRtl ? 'ArrowLeft' : 'ArrowRight';
    const backwardKey = isRtl ? 'ArrowRight' : 'ArrowLeft';
    let next: number;
    switch (event.key) {
      case forwardKey:
        next = (index + 1) % scopes.length;
        break;
      case backwardKey:
        next = (index - 1 + scopes.length) % scopes.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = scopes.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const scope = scopes[next];
    if (!scope) return;
    setSelectedId(scope.id);
    const tab = tabRefs.current.get(scope.id);
    tab?.focus({ preventScroll: true });
    tab?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };

  // Git diff paths are repo-root-relative while workspace preview resolves
  // against the registered workspace root. Match only when the resolved git
  // directory equals that root AND the root is confirmed as the git root
  // (a workspace that is a subdirectory of the repo would otherwise double the
  // prefix or read a same-named file); worktrees already differ in gitCwd.
  const previewCandidate = Boolean(
    onOpenFilePreviewPath &&
      workspaceCwd &&
      gitCwd === workspaceCwd &&
      probeWorkspaceGitRoot &&
      (selectedScope?.kind === 'uncommitted' ||
        selectedScope?.kind === 'commit'),
  );
  const [workspaceGitRootConfirmed, setWorkspaceGitRootConfirmed] =
    useState(false);
  useEffect(() => {
    setWorkspaceGitRootConfirmed(false);
    if (!previewCandidate || !probeWorkspaceGitRoot) return;
    let active = true;
    probeWorkspaceGitRoot().then(
      (confirmed) => {
        if (active) setWorkspaceGitRootConfirmed(confirmed === true);
      },
      () => {
        if (active) setWorkspaceGitRootConfirmed(false);
      },
    );
    return () => {
      active = false;
    };
  }, [previewCandidate, probeWorkspaceGitRoot, workspaceCwd, gitCwd]);
  const canPreviewWorkspaceFiles =
    previewCandidate && workspaceGitRootConfirmed;
  const previewHandler = canPreviewWorkspaceFiles
    ? onOpenFilePreviewPath
    : undefined;

  const isTurnSelected = activeScopeId === 'turn' && hasTurnChanges;
  const selectedGitUnit =
    selectedScope && selectedScope.kind !== 'turn' ? selectedScope : undefined;
  const selectedPrUnavailable =
    selectedGitUnit?.kind === 'pr' && selectedGitUnit.state === 'unavailable';

  return (
    <div className={styles.root} aria-busy={gitActive && loading}>
      {showHeaderBar && (
        <div className={styles.headerBar}>
          {hasTabs ? (
            <div
              className={styles.scopeRow}
              role="tablist"
              aria-label={t('turnOutputs.review')}
            >
              {scopes.map((scope, index) => {
                const badgeHidden =
                  scope.kind === 'commit' ||
                  (scope.kind === 'pr' && scope.state === 'unavailable');
                const isSelected = activeScopeId === scope.id;
                return (
                  <button
                    key={scope.id}
                    ref={(el) => {
                      if (el) tabRefs.current.set(scope.id, el);
                      else tabRefs.current.delete(scope.id);
                    }}
                    type="button"
                    role="tab"
                    id={`changes-scope-tab-${scope.id}`}
                    aria-selected={isSelected}
                    aria-controls="changes-scope-tabpanel"
                    tabIndex={isSelected ? 0 : -1}
                    className={`${styles.scopeChip} ${
                      isSelected ? styles.scopeChipActive : ''
                    }`}
                    onClick={() => setSelectedId(scope.id)}
                    onKeyDown={(event) => handleTabKeyDown(event, index)}
                    title={
                      scope.kind === 'commit'
                        ? sanitizeControlChars(scope.subject)
                        : undefined
                    }
                  >
                    <span className={styles.scopeChipLabel}>
                      {scopeLabel(
                        scope,
                        t('changeOverview.uncommitted'),
                        t('changes.scopeTurn'),
                      )}
                    </span>
                    {!badgeHidden && (
                      <span className={styles.scopeBadge}>
                        {scope.filesCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ) : (
            <span className={styles.toolbarTitle}>
              {t('turnOutputs.review')}
            </span>
          )}
          <button
            type="button"
            className={styles.refreshButton}
            onClick={refresh}
            disabled={loading}
            aria-label={t('changeOverview.refresh')}
            title={t('changeOverview.refresh')}
          >
            <RefreshCwIcon size={14} />
          </button>
        </div>
      )}

      {showHeaderBar && gitAvailable && commitsTruncated && !isTurnSelected && (
        <div className={styles.commitsNote}>
          {t('changeOverview.hiddenCommits')}
        </div>
      )}

      {isTurnSelected ? (
        <div
          className={styles.turnBody}
          role={hasTabs ? 'tabpanel' : undefined}
          id={hasTabs ? 'changes-scope-tabpanel' : undefined}
          aria-labelledby={hasTabs ? 'changes-scope-tab-turn' : undefined}
          tabIndex={hasTabs ? 0 : undefined}
        >
          {renderTurnChanges()}
        </div>
      ) : (
        <div
          className={styles.body}
          key={selectedGitUnit?.id ?? activeScopeId ?? 'none'}
          role={hasTabs ? 'tabpanel' : undefined}
          id={hasTabs ? 'changes-scope-tabpanel' : undefined}
          aria-labelledby={
            hasTabs && selectedGitUnit
              ? `changes-scope-tab-${selectedGitUnit.id}`
              : undefined
          }
          tabIndex={hasTabs ? 0 : undefined}
        >
          {!gitActive ? (
            renderTurnChanges()
          ) : !gitAvailable ? (
            <div className={styles.message}>{t('changeOverview.notGit')}</div>
          ) : loadFailed ? (
            <div className={styles.message}>
              {t('changeOverview.loadFailed')}
            </div>
          ) : loading && units.length === 0 ? (
            <div className={styles.message}>{t('changeOverview.loading')}</div>
          ) : !selectedGitUnit ? (
            <div className={styles.message}>{t('changeOverview.empty')}</div>
          ) : (
            <>
              <div className={styles.scaleHeader}>
                <span className={styles.scaleTitle}>
                  {selectedGitUnit.kind === 'commit'
                    ? sanitizeControlChars(selectedGitUnit.subject)
                    : scopeLabel(
                        selectedGitUnit,
                        t('changeOverview.uncommitted'),
                        t('changes.scopeTurn'),
                      )}
                </span>
                {!selectedPrUnavailable && (
                  <>
                    <span>
                      {t('changeOverview.files', {
                        count: selectedGitUnit.filesCount,
                      })}
                    </span>
                    <LineStats
                      additions={selectedGitUnit.additions}
                      deletions={selectedGitUnit.deletions}
                      className={styles.lineStats}
                      additionsClassName={styles.additions}
                      deletionsClassName={styles.deletions}
                    />
                  </>
                )}
                {selectedGitUnit.kind === 'pr' && selectedGitUnit.url && (
                  <a
                    href={selectedGitUnit.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={styles.prLink}
                    onClick={(event) =>
                      openExternalLink(event, selectedGitUnit.url)
                    }
                  >
                    {t('changeOverview.openPr')}
                  </a>
                )}
              </div>

              {selectedGitUnit.files.length > 0 && !selectedPrUnavailable && (
                <ChangesLensSlot
                  unit={selectedGitUnit}
                  files={selectedGitUnit.files}
                  workspaceCwd={workspaceCwd}
                  sessionId={sessionId}
                  activeFilterPaths={lensFilterPaths}
                  setFilterPaths={setLensFilterPaths}
                />
              )}

              {selectedPrUnavailable ? (
                <div className={styles.message}>
                  {t(
                    unavailableMessageKey(
                      selectedGitUnit as Extract<
                        ChangeOverviewUnit,
                        { kind: 'pr' }
                      >,
                    ),
                  )}
                </div>
              ) : selectedGitUnit.files.length === 0 &&
                selectedGitUnit.hiddenCount === 0 ? (
                <div className={styles.message}>
                  {t(
                    selectedGitUnit.kind === 'uncommitted' && !loading
                      ? 'changeOverview.emptyUncommitted'
                      : 'changeOverview.empty',
                  )}
                </div>
              ) : selectedGitUnit.files.length > 0 ? (
                (() => {
                  const displayedFiles = lensFilterPaths
                    ? selectedGitUnit.files.filter((file) =>
                        lensFilterPaths.has(file.path),
                      )
                    : selectedGitUnit.files;
                  if (displayedFiles.length === 0) {
                    return (
                      <div className={styles.message}>
                        {t('changeOverview.empty')}
                      </div>
                    );
                  }
                  return (
                    <div className={styles.fileList}>
                      {selectedGitUnit.kind === 'uncommitted' && workspaceCwd
                        ? displayedFiles.map((file) => (
                            <UncommittedFileRow
                              key={`${gitCwd ?? ''}\0${sessionId ?? ''}\0${file.oldPath ?? ''}\0${file.path}`}
                              workspaceCwd={workspaceCwd}
                              gitCwd={gitCwd}
                              sessionId={sessionId}
                              file={file}
                              refreshGeneration={refreshGeneration}
                              onPreviewPath={previewHandler}
                            />
                          ))
                        : displayedFiles.map((file) => {
                            const displayName = sanitizeControlChars(file.path);
                            return (
                              <div key={file.path} className={styles.fileItem}>
                                <div className={styles.fileRow}>
                                  <span
                                    className={styles.filePath}
                                    title={displayName}
                                  >
                                    {displayName}
                                  </span>
                                  {file.isBinary ? (
                                    <span className={styles.fileBinary}>~</span>
                                  ) : (
                                    <LineStats
                                      additions={file.additions}
                                      deletions={file.deletions}
                                      className={`${styles.lineStats} ${styles.fileStats}`}
                                      additionsClassName={styles.additions}
                                      deletionsClassName={styles.deletions}
                                    />
                                  )}
                                  {selectedGitUnit.kind === 'commit' &&
                                    previewHandler && (
                                      <button
                                        type="button"
                                        className={styles.previewButton}
                                        onClick={() =>
                                          previewHandler(file.path)
                                        }
                                        title={`${t('turnOutputs.preview')} ${displayName}`}
                                      >
                                        {t('turnOutputs.preview')}
                                      </button>
                                    )}
                                </div>
                              </div>
                            );
                          })}
                    </div>
                  );
                })()
              ) : null}

              {selectedGitUnit.hiddenCount > 0 && (
                <div className={styles.hiddenNote}>
                  {t('changeOverview.hiddenFiles', {
                    count: selectedGitUnit.hiddenCount,
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
