import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  useConnection,
  useWorkspace,
  useWorkspaceActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import {
  useWorkspaceArtifactLibrary,
  type WorkspaceArtifactLibraryReader,
  type WorkspaceArtifactLibraryRequestError,
  type WorkspaceArtifactLibraryRow,
} from '../../hooks/useWorkspaceArtifactLibrary';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import { FileTypeIcon } from '../FileTypeIcon';
import { Button } from '../ui/button';
import { ArtifactDetail } from './ArtifactPanel';
import {
  artifactDisplayName,
  artifactKindLabel,
  classifyWorkspaceArtifactDispatch,
  formatArtifactSize,
  isDocxFile,
  isWebPreviewSnapshotArtifact,
  normalizeArtifactMimeType,
  pathExtension,
} from './artifactUtils';
import { useArtifactWorkspaceTarget } from './useArtifactWorkspaceTarget';
import styles from './WorkspaceArtifactLibraryPage.module.css';

export const DEFAULT_ARTIFACT_LIBRARY_RENDER_STEP = 50;

export interface WorkspaceArtifactLibraryPageProps {
  workspaceCwd: string | undefined;
  onOpenSession: (
    sessionId: string,
    archiveState: 'active' | 'archived',
  ) => void;
  onJumpToSessionArtifact: (
    sessionId: string,
    artifactId: string,
    archiveState: 'active' | 'archived',
  ) => void;
  reader?: WorkspaceArtifactLibraryReader;
  features?: readonly string[];
  isSessionLive?: (sessionId: string) => boolean;
  renderLimitStep?: number;
}

const artifactTypes = [
  'web',
  'document',
  'image',
  'table',
  'media',
  'other',
] as const;

function artifactType(
  artifact: WorkspaceArtifactLibraryRow['artifact'],
): (typeof artifactTypes)[number] {
  const path = artifact.workspacePath || artifact.url || artifact.title;
  const kind = artifactKindLabel(artifact.kind, path).toLowerCase();
  const mime = normalizeArtifactMimeType(artifact.mimeType);
  if (
    isWebPreviewSnapshotArtifact(artifact) ||
    kind === 'html' ||
    mime === 'text/html'
  )
    return 'web';
  if (
    ['excel', 'csv', 'tsv', 'spreadsheet'].includes(kind) ||
    [
      'text/csv',
      'text/tab-separated-values',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.oasis.opendocument.spreadsheet',
    ].includes(mime)
  )
    return 'table';
  if (kind === 'image' || mime.startsWith('image/')) return 'image';
  if (kind === 'audio' || kind === 'video' || /^(audio|video)\//.test(mime))
    return 'media';
  if (
    ['document', 'markdown', 'pdf', 'word', 'powerpoint', 'notebook'].includes(
      kind,
    ) ||
    isDocxFile(path, mime) ||
    pathExtension(path) === '.txt' ||
    [
      'text/plain',
      'text/markdown',
      'application/pdf',
      'application/msword',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/vnd.oasis.opendocument.text',
      'application/vnd.oasis.opendocument.presentation',
    ].includes(mime)
  )
    return 'document';
  return kind === 'link' ? 'web' : 'other';
}

function formatSessionLabel(
  row: Pick<WorkspaceArtifactLibraryRow, 'sessionId' | 'session'>,
  fallbackPrefix: string,
): string {
  const name = row.session.displayName?.trim();
  return name && name.length > 0
    ? name
    : `${fallbackPrefix} ${row.sessionId.slice(0, 8)}`;
}

function describeRequestError(
  error: WorkspaceArtifactLibraryRequestError,
  t: (key: string) => string,
): string {
  if (error.status === 409 && error.code === 'artifact_library_unavailable') {
    return t('workspaceArtifactLibrary.persistenceUnavailable');
  }
  if (error.status === 503 && error.code === 'workspace_runtime_unavailable') {
    return t('workspaceArtifactLibrary.runtimeUnavailable');
  }
  return `${t('workspaceArtifactLibrary.loadFailed')} ${error.message}`;
}

export function WorkspaceArtifactLibraryPage(
  props: WorkspaceArtifactLibraryPageProps,
) {
  return <WorkspaceLibrary key={props.workspaceCwd} {...props} />;
}

function WorkspaceLibrary({
  workspaceCwd,
  onOpenSession,
  onJumpToSessionArtifact,
  reader: readerProp,
  features: featuresProp,
  isSessionLive: isSessionLiveProp,
  renderLimitStep = DEFAULT_ARTIFACT_LIBRARY_RENDER_STEP,
}: WorkspaceArtifactLibraryPageProps) {
  const { t, language } = useI18n();
  const workspace = useWorkspace();
  const workspaceActions = useWorkspaceActions();
  const connection = useConnection();
  const reader = readerProp ?? workspaceActions;
  const features = featuresProp ?? workspace.capabilities?.features;
  const workspaceTarget = useArtifactWorkspaceTarget(workspaceCwd);

  const [liveRevision, setLiveRevision] = useState(0);
  useEffect(() => {
    if (isSessionLiveProp || !workspaceCwd || !workspace.client) return;
    const store = getSessionCatalogStore(workspace.client);
    return store.subscribeLiveSessions(workspaceCwd, () => {
      setLiveRevision((value) => value + 1);
    });
  }, [isSessionLiveProp, workspace.client, workspaceCwd]);

  const checkSessionLive = useCallback(
    (sessionId: string): boolean => {
      if (isSessionLiveProp) return isSessionLiveProp(sessionId);
      if (
        connection.sessionId === sessionId &&
        connection.status === 'connected'
      )
        return true;
      if (!workspaceCwd || !workspace.client) return false;
      void liveRevision;
      return (
        getSessionCatalogStore(workspace.client).getLiveSession(
          workspaceCwd,
          sessionId,
        ) !== undefined
      );
    },
    [
      connection.sessionId,
      connection.status,
      isSessionLiveProp,
      liveRevision,
      workspace.client,
      workspaceCwd,
    ],
  );

  const library = useWorkspaceArtifactLibrary({
    workspaceSelector: workspaceCwd,
    reader,
    features,
  });

  const [filterText, setFilterText] = useState('');
  const [type, setType] = useState('');
  const [source, setSource] = useState('');
  const [archiveState, setArchiveState] = useState('');
  const [sort, setSort] = useState('time');
  const [selectedKey, setSelectedKey] = useState<string | undefined>(undefined);
  const [activatedKey, setActivatedKey] = useState<string | undefined>(
    undefined,
  );
  const [activationNonce, setActivationNonce] = useState(0);
  const [renderLimit, setRenderLimit] = useState(renderLimitStep);

  useEffect(() => {
    setRenderLimit(renderLimitStep);
  }, [library.owner?.generation, library.owner?.workspaceKey, renderLimitStep]);

  const sessionFallback = t('workspaceArtifactLibrary.sessionFallback');
  const normalizedFilter = filterText.trim().toLowerCase();

  const sessions = useMemo(() => {
    const labels = new Map<string, string>();
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const row of library.rows) {
      if (labels.has(row.sessionId)) continue;
      const label = formatSessionLabel(row, sessionFallback);
      if (seen.has(label)) duplicates.add(label);
      seen.add(label);
      labels.set(row.sessionId, label);
    }
    for (const [id, label] of labels) {
      if (duplicates.has(label)) labels.set(id, `${label} · ${id}`);
    }
    return labels;
  }, [library.rows, sessionFallback]);

  const filteredRows = useMemo(() => {
    const rows = library.rows.filter((row) => {
      if (source && source !== row.sessionId) return false;
      if (archiveState && archiveState !== row.session.archiveState)
        return false;
      if (type && type !== artifactType(row.artifact)) return false;
      if (!normalizedFilter) return true;
      const title = artifactDisplayName(row.artifact).toLowerCase();
      const description = (row.artifact.description ?? '').toLowerCase();
      const path = (row.artifact.workspacePath ?? '').toLowerCase();
      const label = formatSessionLabel(row, sessionFallback).toLowerCase();
      return (
        title.includes(normalizedFilter) ||
        description.includes(normalizedFilter) ||
        path.includes(normalizedFilter) ||
        label.includes(normalizedFilter)
      );
    });
    if (sort === 'name') {
      const collator = new Intl.Collator(language, {
        numeric: true,
        sensitivity: 'base',
      });
      rows.sort((a, b) =>
        collator.compare(
          artifactDisplayName(a.artifact),
          artifactDisplayName(b.artifact),
        ),
      );
    } else if (sort === 'size') {
      rows.sort(
        (a, b) => (b.artifact.sizeBytes ?? -1) - (a.artifact.sizeBytes ?? -1),
      );
    }
    return rows;
  }, [
    library.rows,
    normalizedFilter,
    sessionFallback,
    type,
    source,
    archiveState,
    sort,
    language,
  ]);

  const visibleRows = useMemo(
    () => filteredRows.slice(0, renderLimit),
    [filteredRows, renderLimit],
  );

  // The list is the page's landing view: nothing is selected or previewed
  // until the user clicks a row (#18508). A passive fallback also had to be
  // re-decided on every liveness poll, so it could not keep a user choice
  // once that row went cold.
  const selectedRow = useMemo(() => {
    if (!selectedKey) return undefined;
    return filteredRows.find((row) => row.key === selectedKey);
  }, [filteredRows, selectedKey]);

  const handleRowActivate = (row: WorkspaceArtifactLibraryRow) => {
    const dispatch = classifyWorkspaceArtifactDispatch(
      row.artifact,
      checkSessionLive(row.sessionId),
    );
    if (dispatch.kind === 'jump_web_preview_snapshot') {
      onJumpToSessionArtifact(
        row.sessionId,
        row.artifact.id,
        row.session.archiveState,
      );
      return;
    }
    setSelectedKey(row.key);
    setActivatedKey(row.key);
    setActivationNonce((value) => value + 1);
  };

  const progressCounter =
    library.progress.total !== undefined
      ? `${library.progress.received}/${library.progress.total}`
      : `${library.progress.received}`;

  return (
    <div
      className={styles.container}
      data-testid="workspace-artifact-library-page"
    >
      <div className={styles.toolbar}>
        <p className={styles.description}>
          {t('workspaceArtifactLibrary.description')}
        </p>
        <div className={styles.toolbarControls}>
          <input
            type="search"
            className={styles.filterInput}
            data-testid="workspace-artifact-library-filter"
            placeholder={t('workspaceArtifactLibrary.filterPlaceholder')}
            aria-label={t('workspaceArtifactLibrary.filterPlaceholder')}
            value={filterText}
            onChange={(event) => setFilterText(event.target.value)}
          />
          <Button
            variant="outline"
            size="sm"
            data-testid="workspace-artifact-library-refresh"
            onClick={library.refresh}
          >
            {t('workspaceArtifactLibrary.refresh')}
          </Button>
        </div>
      </div>

      <div className={styles.filters}>
        <select
          aria-label={t('workspaceArtifactLibrary.type')}
          value={type}
          onChange={(event) => setType(event.target.value)}
        >
          <option value="">{t('workspaceArtifactLibrary.allTypes')}</option>
          {artifactTypes.map((key) => (
            <option key={key} value={key}>
              {t(`workspaceArtifactLibrary.${key}`)}
            </option>
          ))}
        </select>
        <select
          aria-label={t('workspaceArtifactLibrary.source')}
          value={source}
          onChange={(event) => setSource(event.target.value)}
        >
          <option value="">{t('workspaceArtifactLibrary.allSessions')}</option>
          {source && !sessions.has(source) && (
            <option value={source}>
              {sessionFallback} {source.slice(0, 8)}
            </option>
          )}
          {Array.from(sessions, ([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
        <select
          aria-label={t('workspaceArtifactLibrary.state')}
          value={archiveState}
          onChange={(event) => setArchiveState(event.target.value)}
        >
          <option value="">{t('workspaceArtifactLibrary.allStates')}</option>
          <option value="active">
            {t('workspaceArtifactLibrary.activeBadge')}
          </option>
          <option value="archived">
            {t('workspaceArtifactLibrary.archivedBadge')}
          </option>
        </select>
        <select
          aria-label={t('workspaceArtifactLibrary.sort')}
          value={sort}
          onChange={(event) => setSort(event.target.value)}
        >
          {['time', 'name', 'size'].map((key) => (
            <option key={key} value={key}>
              {t(`workspaceArtifactLibrary.${key}`)}
            </option>
          ))}
        </select>
      </div>

      <div
        className={styles.statusBar}
        role="status"
        data-testid="workspace-artifact-library-status"
      >
        {library.rows.length > 0 && (
          <span>
            {t('workspaceArtifactLibrary.results')} {filteredRows.length}/
            {library.rows.length}
          </span>
        )}
        {library.scanning && (
          <span>
            {t('workspaceArtifactLibrary.scanning')} ({progressCounter})
          </span>
        )}
        {!library.scanning &&
          library.complete &&
          library.sessionErrors.length === 0 && (
            <span>
              {t('workspaceArtifactLibrary.enumerationComplete')} (
              {progressCounter})
            </span>
          )}
        {!library.scanning &&
          library.complete &&
          library.sessionErrors.length > 0 && (
            <span>
              {t('workspaceArtifactLibrary.finishedWithErrors')} (
              {progressCounter})
            </span>
          )}
      </div>

      {library.partial && !library.requestError && (
        <div
          className={styles.banner}
          role="alert"
          data-testid="workspace-artifact-library-partial-banner"
        >
          <span>
            {t('workspaceArtifactLibrary.partialBanner')} ({progressCounter})
          </span>
          <Button variant="outline" size="sm" onClick={library.refresh}>
            {t('workspaceArtifactLibrary.retry')}
          </Button>
        </div>
      )}

      {library.requestError && (
        <div
          className={`${styles.banner} ${styles.errorBanner}`}
          role="alert"
          data-testid="workspace-artifact-library-request-error"
        >
          <span>{describeRequestError(library.requestError, t)}</span>
          <Button variant="outline" size="sm" onClick={library.refresh}>
            {t('workspaceArtifactLibrary.retry')}
          </Button>
        </div>
      )}

      {library.sessionErrors.length > 0 && (
        <div
          className={styles.sessionErrors}
          role="region"
          aria-label={t('workspaceArtifactLibrary.sessionErrorsTitle')}
          data-testid="workspace-artifact-library-session-errors"
        >
          <strong>{t('workspaceArtifactLibrary.sessionErrorsTitle')}</strong>
          <ul className={styles.sessionErrorsList}>
            {library.sessionErrors.map((err) => (
              <li key={err.sessionId}>
                <code>{err.sessionId.slice(0, 8)}</code> · {err.code}:{' '}
                {err.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {!library.scanning &&
        library.complete &&
        !library.requestError &&
        library.rows.length === 0 &&
        library.sessionErrors.length === 0 && (
          <p
            className={styles.emptyState}
            data-testid="workspace-artifact-library-empty"
          >
            {t('workspaceArtifactLibrary.empty')}
          </p>
        )}

      {!library.scanning &&
        library.rows.length > 0 &&
        filteredRows.length === 0 && (
          <p
            className={styles.emptyState}
            data-testid="workspace-artifact-library-filter-empty"
          >
            {t('workspaceArtifactLibrary.filterEmpty')}
          </p>
        )}

      {visibleRows.length > 0 && (
        <div className={styles.body}>
          <div className={styles.listPane}>
            <ul
              className={styles.rows}
              data-testid="workspace-artifact-library-rows"
            >
              {visibleRows.map((row) => {
                const displayName = artifactDisplayName(row.artifact);
                const sessionLabel = formatSessionLabel(row, sessionFallback);
                const size = formatArtifactSize(row.artifact.sizeBytes);
                const timestamp =
                  row.artifact.updatedAt || row.artifact.createdAt;
                const isSelected = selectedRow?.key === row.key;
                const isArchived = row.session.archiveState === 'archived';
                const dispatch = classifyWorkspaceArtifactDispatch(
                  row.artifact,
                  checkSessionLive(row.sessionId),
                );
                return (
                  <li
                    key={row.key}
                    className={`${styles.rowCard} ${
                      isSelected ? styles.rowCardSelected : ''
                    }`}
                    data-testid="workspace-artifact-library-row"
                    data-artifact-id={row.artifact.id}
                    data-session-id={row.sessionId}
                  >
                    <button
                      type="button"
                      className={styles.rowSelectButton}
                      onClick={() => handleRowActivate(row)}
                      aria-pressed={
                        dispatch.kind === 'jump_web_preview_snapshot'
                          ? undefined
                          : isSelected
                      }
                      title={
                        dispatch.kind === 'jump_web_preview_snapshot'
                          ? t('workspaceArtifactLibrary.jumpToPreview')
                          : displayName
                      }
                    >
                      <span className={styles.rowTitleGroup}>
                        <FileTypeIcon
                          name={
                            row.artifact.workspacePath ?? row.artifact.title
                          }
                          mimeType={row.artifact.mimeType}
                          size={16}
                          strokeWidth={1.7}
                          aria-hidden
                        />
                        <span className={styles.rowTitle}>{displayName}</span>
                      </span>
                      {size && <span>{size}</span>}
                    </button>
                    <div className={styles.rowMeta}>
                      <button
                        type="button"
                        className={styles.sessionLink}
                        data-testid="workspace-artifact-library-session-link"
                        onClick={() =>
                          onOpenSession(row.sessionId, row.session.archiveState)
                        }
                        title={t('workspaceArtifactLibrary.openSession')}
                      >
                        <span>{sessionLabel}</span>
                        <span className={styles.archiveBadge}>
                          {t(
                            isArchived
                              ? 'workspaceArtifactLibrary.archivedBadge'
                              : 'workspaceArtifactLibrary.activeBadge',
                          )}
                        </span>
                      </button>
                      {timestamp && (
                        <time dateTime={timestamp}>
                          {new Date(timestamp).toLocaleString()}
                        </time>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            {filteredRows.length > visibleRows.length && (
              <Button
                variant="outline"
                size="sm"
                data-testid="workspace-artifact-library-load-more"
                onClick={() =>
                  setRenderLimit((current) => current + renderLimitStep)
                }
              >
                {t('workspaceArtifactLibrary.loadMore')} ({visibleRows.length}/
                {filteredRows.length})
              </Button>
            )}
          </div>
          {selectedRow && workspaceTarget && (
            <div
              className={styles.detailPane}
              data-testid="workspace-artifact-library-detail"
            >
              <ArtifactDetail
                key={`${selectedRow.key}:${
                  selectedRow.key === activatedKey ? activationNonce : 0
                }`}
                artifact={selectedRow.artifact}
                sourceSessionId={selectedRow.sessionId}
                workspaceActions={workspaceTarget.actions}
                onSnapshotSessionNotFound={
                  selectedRow.key === activatedKey
                    ? () =>
                        onJumpToSessionArtifact(
                          selectedRow.sessionId,
                          selectedRow.artifact.id,
                          selectedRow.session.archiveState,
                        )
                    : undefined
                }
              />
            </div>
          )}
          {!(selectedRow && workspaceTarget) && (
            <p
              className={styles.selectPrompt}
              data-testid="workspace-artifact-library-select-prompt"
            >
              {t('workspaceArtifactLibrary.selectPrompt')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
