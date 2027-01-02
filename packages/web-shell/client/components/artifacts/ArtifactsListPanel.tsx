import { useEffect, useState } from 'react';
import { useWebShellCustomization } from '../../customization';
import { useFilterInput } from '../../hooks/useFilterInput';
import { useI18n } from '../../i18n';
import { FileTypeIcon } from '../FileTypeIcon';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Skeleton } from '../ui/skeleton';
import { artifactDisplayName, formatArtifactSize } from './artifactUtils';
import { ArtifactIcon } from './ArtifactIcon';
import {
  ArtifactActionsSlot,
  useHasArtifactActionSlots,
} from '../../plugins/FileAndArtifactSlots';
import {
  isHttpArtifactUrl,
  type WebShellSessionArtifact,
} from './session-artifact-contract';
import styles from './ArtifactsListPanel.module.css';

export type ArtifactListRoleFilter = 'all' | 'deliverable' | 'reference';

export interface ArtifactsListFilterState {
  search: string;
  role: ArtifactListRoleFilter;
}

interface ArtifactsListPanelProps {
  artifacts: readonly WebShellSessionArtifact[];
  sessionId?: string;
  currentTurnId?: string;
  loading?: boolean;
  filterState?: ArtifactsListFilterState;
  onFilterStateChange?: (state: ArtifactsListFilterState) => void;
  onOpenArtifact?: (artifactId: string) => void;
}

export function useArtifactsListFilter(scopeKey: string, sessionKey = '') {
  const [stored, setStored] = useState<
    ArtifactsListFilterState & { key: string; sessionKey: string }
  >({ key: '', sessionKey: '', search: '', role: 'all' });
  useEffect(() => {
    if (!sessionKey) return;
    setStored((previous) =>
      previous.sessionKey === sessionKey
        ? previous
        : { key: '', sessionKey, search: '', role: 'all' },
    );
  }, [sessionKey]);
  const filterState: ArtifactsListFilterState =
    stored.key === scopeKey && stored.sessionKey === sessionKey
      ? { search: stored.search, role: stored.role }
      : { search: '', role: 'all' };
  const onFilterStateChange = (next: ArtifactsListFilterState) =>
    setStored({ key: scopeKey, sessionKey, ...next });
  return { filterState, onFilterStateChange };
}

/**
 * Session artifact list shown as a right-panel tab. The list reads the live
 * `artifacts` prop rather than a tab payload, so the tab stays serializable and
 * never shows a stale snapshot.
 */
export function ArtifactsListPanel(props: ArtifactsListPanelProps) {
  return <SessionList key={props.sessionId} {...props} />;
}

function SessionList({
  artifacts,
  sessionId,
  currentTurnId,
  loading = false,
  filterState,
  onFilterStateChange,
  onOpenArtifact,
}: ArtifactsListPanelProps) {
  const { t, language } = useI18n();
  const [localRole, setLocalRole] = useState<ArtifactListRoleFilter>('all');
  const role = filterState ? filterState.role : localRole;
  const {
    filterValue: search,
    inputProps,
    reset: resetSearch,
  } = useFilterInput((nextSearch) => {
    if (filterState && onFilterStateChange) {
      onFilterStateChange({ search: nextSearch, role });
    }
  }, filterState?.search ?? '');
  const setRole = (nextRole: ArtifactListRoleFilter) => {
    if (filterState && onFilterStateChange) {
      onFilterStateChange({ search, role: nextRole });
      return;
    }
    setLocalRole(nextRole);
  };
  const { artifact: host } = useWebShellCustomization();
  const hasArtifactActionSlots = useHasArtifactActionSlots();

  if (loading) {
    return (
      <ul
        className={styles.files}
        data-testid="artifacts-list-skeleton"
        role="status"
        aria-label={t('common.loading')}
      >
        {[72, 88, 64].map((width) => (
          <li key={width} className={styles.file}>
            <Skeleton className="size-4 shrink-0 rounded-sm" />
            <Skeleton className="h-4" style={{ width: `${width}%` }} />
          </li>
        ))}
      </ul>
    );
  }

  if (artifacts.length === 0) {
    return (
      <p className={styles.emptyDescription} data-testid="artifacts-list-empty">
        {t('environment.artifactsEmpty')}
      </p>
    );
  }

  const query = search.trim().toLowerCase();
  const date = new Intl.DateTimeFormat(language, {
    dateStyle: 'short',
    timeStyle: 'short',
  });
  const normalizedCurrentTurnId = currentTurnId?.trim();
  const rows = artifacts.map((artifact) => {
    const context = {
      turnId: artifact.turnId,
      sourceSessionId: artifact.sessionId ?? sessionId,
    };
    const meta = host?.resolveMeta?.(artifact, context);
    const name = meta?.title?.trim() || artifactDisplayName(artifact);
    const turnIds = artifact.turnAttributions?.length
      ? artifact.turnAttributions
          .filter((entry) => entry.action !== 'removed')
          .map((entry) => entry.turnId.trim())
      : [artifact.turnId?.trim()];
    const current =
      normalizedCurrentTurnId &&
      turnIds.length &&
      turnIds.every(Boolean) &&
      context.sourceSessionId === sessionId
        ? turnIds.includes(normalizedCurrentTurnId)
        : undefined;
    const timestamp = Date.parse(artifact.updatedAt);
    return {
      artifact,
      context,
      meta,
      name,
      current,
      updated: Number.isFinite(timestamp) ? timestamp : -Infinity,
    };
  });
  const grouped =
    rows.every((row) => row.current !== undefined) &&
    rows.some((row) => row.current) &&
    rows.some((row) => !row.current);
  const visible = rows
    .filter(
      ({ artifact, name }) =>
        (role === 'all' || (artifact.role ?? 'deliverable') === role) &&
        (!query ||
          [name, artifact.title, artifact.workspacePath].some((value) =>
            value?.toLowerCase().includes(query),
          )),
    )
    .sort((a, b) => (a.updated === b.updated ? 0 : b.updated - a.updated));

  function renderRow({
    artifact,
    context,
    meta,
    name,
    updated,
  }: (typeof rows)[number]) {
    const subtitle = meta?.subtitle?.trim();
    const iconKey = meta?.iconKey?.trim();
    const isUrlOnly =
      artifact.contentStatus === 'none' &&
      (artifact.storage === 'external_url' ||
        artifact.storage === 'published') &&
      isHttpArtifactUrl(artifact.url);
    // Mirrors `TurnOutputs`: an explicit host badge wins over the marker.
    const badge =
      meta?.badge?.trim() ||
      (artifact.role === 'reference'
        ? t('turnOutputs.artifactReference')
        : undefined);
    return (
      <li
        key={artifact.id}
        className={
          hasArtifactActionSlots ? 'flex items-center gap-1 min-w-0' : undefined
        }
      >
        <button
          type="button"
          className={styles.file}
          title={subtitle ? `${name} — ${subtitle}` : name}
          disabled={meta?.clickable === false}
          onClick={() => {
            if (host?.onClick?.(artifact, context) !== true)
              onOpenArtifact?.(artifact.id);
          }}
        >
          {iconKey ? (
            <ArtifactIcon
              artifact={artifact}
              iconKey={iconKey}
              className={styles.fileIcon}
            />
          ) : (
            <FileTypeIcon
              name={artifact.workspacePath ?? artifact.title}
              mimeType={artifact.mimeType}
              size={16}
              strokeWidth={1.7}
              className={styles.fileIcon}
              aria-hidden
            />
          )}
          <span className={styles.details}>
            <span className={styles.artifactFileName}>{name}</span>
            <span className={styles.metadata}>
              {badge && <span data-testid="artifact-list-badge">{badge}</span>}
              {typeof artifact.sizeBytes === 'number' &&
                Number.isFinite(artifact.sizeBytes) &&
                artifact.sizeBytes >= 0 && (
                  <span>{formatArtifactSize(artifact.sizeBytes)}</span>
                )}
              {Number.isFinite(updated) && (
                <time dateTime={artifact.updatedAt}>
                  <span className="sr-only">
                    {t('artifact.field.updated')}{' '}
                  </span>
                  {date.format(updated)}
                </time>
              )}
              {artifact.status === 'missing' && (
                <span>{t('artifact.value.status.missing')}</span>
              )}
              {artifact.status === 'changed' && (
                <span>{t('artifact.value.status.changed')}</span>
              )}
              {artifact.contentStatus === 'oversized' ? (
                <span>{t('turnOutputs.artifactOversized')}</span>
              ) : artifact.contentStatus === 'unavailable' ||
                (artifact.canReadContent === false && !isUrlOnly) ? (
                <span>{t('turnOutputs.artifactContentUnavailable')}</span>
              ) : null}
            </span>
          </span>
        </button>
        {hasArtifactActionSlots && (
          <span className="flex shrink-0 items-center gap-1">
            <ArtifactActionsSlot
              artifact={artifact}
              currentSessionId={artifact.sessionId ?? sessionId}
              surface="artifacts-list"
            />
          </span>
        )}
      </li>
    );
  }

  function renderGroup(items: typeof rows, label?: string) {
    if (!items.length) return null;
    return (
      <>
        {label && <h3 className={styles.groupHeading}>{label}</h3>}
        <ul className={styles.files} aria-label={label}>
          {items.map(renderRow)}
        </ul>
      </>
    );
  }

  return (
    <div className="min-w-0 p-1">
      <Input
        {...inputProps}
        type="search"
        data-workspace-file-filter
        aria-label={t('artifactList.search')}
        placeholder={t('artifactList.search')}
        onKeyDown={(event) => {
          if (
            event.key !== 'Escape' ||
            !search.trim() ||
            event.nativeEvent.isComposing ||
            event.nativeEvent.keyCode === 229
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          resetSearch();
        }}
      />
      <div
        className="my-2 flex flex-wrap gap-1"
        role="group"
        aria-label={t('environment.artifacts')}
      >
        {(
          [
            ['all', t('common.all')],
            ['deliverable', t('artifactList.deliverables')],
            ['reference', t('artifactList.references')],
          ] as const
        ).map(([value, label]) => (
          <Button
            key={value}
            type="button"
            size="sm"
            variant={role === value ? 'secondary' : 'ghost'}
            aria-pressed={role === value}
            onClick={() => setRole(value)}
          >
            {label}
          </Button>
        ))}
      </div>
      <div data-testid="artifacts-list">
        {!visible.length && (
          <p role="status" className={styles.emptyDescription}>
            {t('artifactList.noMatches')}
          </p>
        )}
        {grouped ? (
          <>
            {renderGroup(
              visible.filter((row) => row.current),
              t('artifactList.thisTurn'),
            )}
            {renderGroup(
              visible.filter((row) => !row.current),
              t('artifactList.earlier'),
            )}
          </>
        ) : (
          renderGroup(visible)
        )}
      </div>
    </div>
  );
}
