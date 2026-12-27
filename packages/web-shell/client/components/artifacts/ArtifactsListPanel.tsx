import { useWebShellCustomization } from '../../customization';
import { useI18n } from '../../i18n';
import { FileTypeIcon } from '../FileTypeIcon';
import { Skeleton } from '../ui/skeleton';
import { artifactDisplayName } from './artifactUtils';
import { ArtifactIcon } from './ArtifactIcon';
import type { WebShellSessionArtifact } from './session-artifact-contract';
import styles from './ArtifactsListPanel.module.css';

interface ArtifactsListPanelProps {
  artifacts: readonly WebShellSessionArtifact[];
  sessionId?: string;
  loading?: boolean;
  onOpenArtifact?: (artifactId: string) => void;
}

/**
 * Session artifact list shown as a right-panel tab. The list reads the live
 * `artifacts` prop rather than a tab payload, so the tab stays serializable and
 * never shows a stale snapshot.
 */
export function ArtifactsListPanel({
  artifacts,
  sessionId,
  loading = false,
  onOpenArtifact,
}: ArtifactsListPanelProps) {
  const { t } = useI18n();
  const { artifact: artifactCustomization } = useWebShellCustomization();
  const resolveMeta = artifactCustomization?.resolveMeta;
  const onHostArtifactClick = artifactCustomization?.onClick;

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

  return (
    <ul className={styles.files} data-testid="artifacts-list">
      {artifacts.map((artifact) => {
        const hookContext = {
          turnId: artifact.turnId,
          sourceSessionId: artifact.sessionId ?? sessionId,
        };
        const resolvedMeta = resolveMeta?.(artifact, hookContext) ?? undefined;
        const displayName =
          resolvedMeta?.title?.trim() || artifactDisplayName(artifact);
        const clickable = resolvedMeta?.clickable !== false;
        const subtitle = resolvedMeta?.subtitle?.trim();
        const badge = resolvedMeta?.badge?.trim();
        const iconKey = resolvedMeta?.iconKey?.trim();
        // Mirrors `TurnOutputs`: an explicit host badge wins over the marker.
        const trailingLabel =
          badge ||
          (artifact.role === 'reference'
            ? t('turnOutputs.artifactReference')
            : undefined);
        return (
          <li key={artifact.id}>
            <button
              type="button"
              className={styles.file}
              title={subtitle ? `${displayName} — ${subtitle}` : displayName}
              disabled={!clickable}
              onClick={() => {
                if (!clickable) return;
                if (onHostArtifactClick?.(artifact, hookContext) === true) {
                  return;
                }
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
              <span className={styles.artifactFileName}>{displayName}</span>
              {trailingLabel ? (
                <span
                  data-testid="artifact-list-badge"
                  className="ml-auto shrink-0 text-[11px] opacity-70"
                >
                  {trailingLabel}
                </span>
              ) : null}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
