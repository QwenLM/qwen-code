import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import {
  WorkspaceToolScopeBanner,
  type ActiveManagedToolContext,
} from '../WorkspaceToolScopeBanner';
import { workspaceLabelForCwd } from '../../utils/workspace';
import { ArtifactDetail } from './ArtifactPanel';
import {
  artifactDisplayName,
  artifactKindLabel,
  classifyWorkspaceArtifactDispatch,
  DOCX_MIME_TYPE,
  formatArtifactSize,
  isWebPreviewSnapshotArtifact,
  normalizeArtifactMimeType,
  pathExtension,
} from './artifactUtils';
import { workspaceFileExtension } from './artifact-mime';
import { useArtifactWorkspaceTarget } from './useArtifactWorkspaceTarget';
import styles from './WorkspaceArtifactLibraryPage.module.css';

export const DEFAULT_ARTIFACT_LIBRARY_RENDER_STEP = 50;

export interface WorkspaceArtifactLibraryPageProps {
  workspaceCwd: string | undefined;
  workspaceLabel?: string;
  activeManagedContext?: ActiveManagedToolContext;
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

const EXTRA_IMAGE_EXTENSIONS = new Set(['.tif', '.tiff', '.heic', '.heif']);
const EXTRA_MEDIA_EXTENSIONS = new Set([
  '.aac',
  '.flac',
  '.avi',
  '.mkv',
  '.m4v',
  '.opus',
]);
const EXTRA_DOCUMENT_EXTENSIONS = new Set(['.txt', '.log', '.rtf', '.ipynb']);
// Mirrors the TypeScript guard in packages/core/src/utils/fileUtils.ts.
const TYPESCRIPT_MP2T_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.tsx']);

function urlPathForArtifact(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(trimmed)) {
    try {
      return new URL(trimmed).pathname;
    } catch {
      return trimmed
        .replace(/^[a-zA-Z][a-zA-Z\d+.-]*:\/\/[^/?#]*/, '')
        .split(/[?#]/, 1)[0];
    }
  }
  if (trimmed.startsWith('//')) {
    return trimmed.replace(/^\/\/[^/?#]*/, '').split(/[?#]/, 1)[0];
  }
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed)) {
    return '';
  }
  return trimmed.split(/[?#]/, 1)[0];
}

function artifactDescriptorTarget(
  artifact: WorkspaceArtifactLibraryRow['artifact'],
): { fromUrl: boolean; path: string } {
  if (artifact.workspacePath?.trim()) {
    return { fromUrl: false, path: artifact.workspacePath };
  }
  const url = artifact.url?.trim();
  if (url) {
    const path = urlPathForArtifact(url);
    if (/\./.test(path.split('/').pop() ?? '')) {
      return { fromUrl: true, path };
    }
  }
  return { fromUrl: false, path: artifact.title };
}

function isTypeScriptMp2tArtifact(
  artifact: WorkspaceArtifactLibraryRow['artifact'],
  extension: string,
  mime: string,
): boolean {
  return (
    artifact.kind.toLowerCase() !== 'video' &&
    mime === 'video/mp2t' &&
    TYPESCRIPT_MP2T_EXTENSIONS.has(extension)
  );
}

function artifactIconProps(artifact: WorkspaceArtifactLibraryRow['artifact']): {
  name: string;
  mimeType: string | undefined;
} {
  const { fromUrl, path } = artifactDescriptorTarget(artifact);
  const extension = fromUrl
    ? pathExtension(path)
    : workspaceFileExtension(path);
  const safeExtension = /[?#]/.test(extension) ? '' : extension;
  const mime = normalizeArtifactMimeType(artifact.mimeType);
  return {
    name: path,
    mimeType: isTypeScriptMp2tArtifact(artifact, safeExtension, mime)
      ? undefined
      : mime || undefined,
  };
}

function artifactType(
  artifact: WorkspaceArtifactLibraryRow['artifact'],
): (typeof artifactTypes)[number] {
  const { fromUrl, path } = artifactDescriptorTarget(artifact);
  const extension = fromUrl
    ? pathExtension(path)
    : workspaceFileExtension(path);
  const safeExtension = /[?#]/.test(extension) ? '' : extension;
  const kind = artifactKindLabel(
    artifact.kind,
    fromUrl ? path : safeExtension ? `file${safeExtension}` : undefined,
  ).toLowerCase();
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
      'application/vnd.ms-excel.sheet.macroenabled.12',
      'application/vnd.ms-excel.sheet.binary.macroenabled.12',
      'application/vnd.oasis.opendocument.spreadsheet',
    ].includes(mime)
  )
    return 'table';
  if (
    kind === 'image' ||
    EXTRA_IMAGE_EXTENSIONS.has(safeExtension) ||
    mime.startsWith('image/')
  )
    return 'image';
  if (
    kind === 'audio' ||
    kind === 'video' ||
    EXTRA_MEDIA_EXTENSIONS.has(safeExtension) ||
    (/^(audio|video)\//.test(mime) &&
      !isTypeScriptMp2tArtifact(artifact, safeExtension, mime))
  )
    return 'media';
  if (
    ['document', 'markdown', 'pdf', 'word', 'powerpoint', 'notebook'].includes(
      kind,
    ) ||
    EXTRA_DOCUMENT_EXTENSIONS.has(safeExtension) ||
    [
      'text/plain',
      'text/markdown',
      'application/pdf',
      'application/msword',
      DOCX_MIME_TYPE,
      'application/vnd.ms-word.document.macroenabled.12',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/vnd.ms-powerpoint.presentation.macroenabled.12',
      'application/vnd.oasis.opendocument.text',
      'application/vnd.oasis.opendocument.presentation',
      'application/x-ipynb+json',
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
  workspaceLabel: workspaceLabelProp,
  activeManagedContext,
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
  const lastKnownSessionNames = useRef(new Map<string, string>());

  const sessionNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const row of library.rows) {
      if (names.has(row.sessionId)) continue;
      names.set(row.sessionId, formatSessionLabel(row, sessionFallback));
    }
    if (library.scanning) {
      for (const [id, name] of lastKnownSessionNames.current) {
        if (!names.has(id)) names.set(id, name);
      }
    }
    return names;
  }, [library.rows, library.scanning, sessionFallback]);

  useEffect(() => {
    lastKnownSessionNames.current = sessionNames;
  }, [sessionNames]);

  const sessions = useMemo(() => {
    const labels = new Map(sessionNames);
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const label of labels.values()) {
      if (seen.has(label)) duplicates.add(label);
      seen.add(label);
    }
    for (const [id, label] of labels) {
      if (duplicates.has(label)) labels.set(id, `${label} · ${id}`);
    }
    return labels;
  }, [sessionNames]);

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
      const label = (
        sessions.get(row.sessionId) ?? formatSessionLabel(row, sessionFallback)
      ).toLowerCase();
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
    sessions,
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
  const selectedInLibrary = useMemo(
    () => library.rows.some((row) => row.key === selectedKey),
    [library.rows, selectedKey],
  );

  useEffect(() => {
    if (!selectedKey || selectedRow) return;
    // Only a scanning pass that no longer carries the row at all (a refresh
    // publishes EMPTY_ROWS) may defer; a row the filter excludes clears now.
    if (library.scanning && !selectedInLibrary) return;
    setSelectedKey(undefined);
    setActivatedKey(undefined);
  }, [library.scanning, selectedInLibrary, selectedKey, selectedRow]);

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
  const resolvedWorkspaceLabel = workspaceCwd
    ? (workspaceLabelProp ??
      workspaceLabelForCwd(
        workspaceCwd,
        workspace.capabilities?.workspaces ?? [],
      ))
    : undefined;
  const targetDisplay =
    resolvedWorkspaceLabel &&
    workspaceCwd &&
    resolvedWorkspaceLabel !== workspaceCwd
      ? `${resolvedWorkspaceLabel} (${workspaceCwd})`
      : (resolvedWorkspaceLabel ?? workspaceCwd);
  const managedFallbackNotice =
    activeManagedContext && targetDisplay
      ? activeManagedContext.workspaceLabel
        ? t('workspaceArtifactLibrary.managedFallbackNotice', {
            managedWorkspace: activeManagedContext.workspaceLabel,
            daemonWorkspace: targetDisplay,
          })
        : t('workspaceArtifactLibrary.managedUnboundNotice', {
            daemonWorkspace: targetDisplay,
          })
      : undefined;

  return (
    <div
      className={styles.container}
      data-testid="workspace-artifact-library-page"
    >
      {workspaceCwd && (
        <WorkspaceToolScopeBanner
          tone={activeManagedContext ? 'caution' : 'neutral'}
          serviceLabel={t('workspaceTools.service.localDaemon')}
          targetLabel={resolvedWorkspaceLabel}
          targetPath={workspaceCwd}
          notice={managedFallbackNotice}
        />
      )}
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

      {(library.rows.length > 0 || library.scanning) && (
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
            <option value="">
              {t('workspaceArtifactLibrary.allSessions')}
            </option>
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
      )}

      <div
        className={styles.statusBar}
        role="status"
        data-testid="workspace-artifact-library-status"
      >
        {library.rows.length > 0 && (
          <span aria-live="off">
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
            {targetDisplay
              ? t('workspaceArtifactLibrary.emptyInWorkspace', {
                  workspace: targetDisplay,
                })
              : t('workspaceArtifactLibrary.empty')}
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
                const sessionLabel =
                  sessions.get(row.sessionId) ??
                  formatSessionLabel(row, sessionFallback);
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
                          {...artifactIconProps(row.artifact)}
                          size={16}
                          strokeWidth={1.7}
                          aria-hidden
                        />
                        <span className={styles.rowTitle}>{displayName}</span>
                      </span>
                      {size && <span className={styles.rowSize}>{size}</span>}
                    </button>
                    <div className={styles.rowMeta}>
                      <button
                        type="button"
                        className={styles.sessionLink}
                        data-testid="workspace-artifact-library-session-link"
                        onClick={() =>
                          onOpenSession(row.sessionId, row.session.archiveState)
                        }
                        title={`${t('workspaceArtifactLibrary.openSession')}: ${sessionLabel}`}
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
