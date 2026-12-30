import type { DaemonSessionSummary as Session } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../../i18n';
import { SessionPrBadge } from '../../SessionPrBadge';
import { SelectionContext } from '../SelectableSessionRow';
import { hasLiveManagedWorktree } from '../session-delete-worktree-hint';
import styles from '../WebShellSidebar.module.css';

export type BulkDeleteCandidate = {
  sessions: readonly Session[];
  skipped: readonly Session[];
};

export function snapshotBulkDelete(
  selected: ReadonlyMap<string, Session>,
  catalog: ReadonlyMap<string, Session>,
  canDelete: (session: Session, identity: string) => boolean,
): BulkDeleteCandidate {
  const sessions: Session[] = [];
  const skipped: Session[] = [];
  for (const [identity, fallback] of selected) {
    const latest = catalog.get(identity) ?? fallback;
    const group = canDelete(latest, identity) ? sessions : skipped;
    group.push(Object.freeze({ ...latest }));
  }
  return { sessions, skipped };
}

export function BulkDeleteReview({
  candidate: { sessions, skipped },
  catalog,
  includeChildren,
  identity,
  label,
  isCurrent,
  workspace,
}: {
  candidate: BulkDeleteCandidate;
  catalog: ReadonlyMap<string, Session>;
  includeChildren: boolean;
  identity: (session: Session) => string;
  label: (session: Session) => string;
  isCurrent: (session: Session) => boolean;
  workspace: (session: Session) => string | undefined;
}) {
  const { t } = useI18n();
  const group = (entries: readonly Session[], blocked: boolean) => {
    const title = blocked
      ? t(includeChildren ? 'sidebar.deleteNotDirect' : 'sidebar.deleteSkipped')
      : t('sidebar.delete');
    return (
      <>
        <strong>
          {title} · {entries.length}
        </strong>
        <ul aria-label={title}>
          {entries.map((session) => (
            <li key={identity(session)}>
              <span className={styles.selectionLabel}>
                <span>
                  {label(session)}
                  {hasLiveManagedWorktree(session) &&
                    ` · ${t('gitMode.worktree')}`}
                </span>
                <SelectionContext
                  session={session}
                  current={isCurrent(session)}
                  workspace={workspace(session)}
                  blocked={blocked && !includeChildren}
                />
              </span>
              {session.prs?.length ? (
                <SessionPrBadge
                  prs={session.prs}
                  sessionId={session.sessionId}
                  compact
                  watchIconOnly
                />
              ) : null}
            </li>
          ))}
        </ul>
      </>
    );
  };
  return (
    <>
      {skipped.length > 0 && (
        <p className={styles.confirmDescription}>
          {includeChildren
            ? t('sidebar.deleteCascadeNote')
            : t('sidebar.bulkDeleteSkippedNote', { count: skipped.length })}
        </p>
      )}
      <div
        className={styles.deleteReview}
        role="region"
        aria-label={t('sidebar.selectedSessions', {
          count: sessions.length + skipped.length,
        })}
        tabIndex={0}
      >
        {group(sessions, false)}
        {skipped.length > 0 &&
          group(
            includeChildren
              ? skipped.map((item) => catalog.get(identity(item)) ?? item)
              : skipped,
            true,
          )}
      </div>
    </>
  );
}
