import type { DaemonSessionSummary as Session } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { SessionPrBadge } from '../SessionPrBadge';
import { SelectionContext } from './SelectableSessionRow';
import styles from './WebShellSidebar.module.css';

export type BulkDeleteCandidate = {
  sessions: readonly Session[];
  skipped: readonly Session[];
};

export function snapshotBulkDelete(
  selected: Iterable<Session>,
  deletable: readonly Session[],
  catalog: readonly Session[],
  identity: (session: Session) => string,
): BulkDeleteCandidate {
  const byId = new Map(catalog.map((item) => [identity(item), item]));
  const snapshot = (session: Session) => {
    const latest = byId.get(identity(session)) ?? session;
    return Object.freeze({
      ...session,
      prs: latest.prs,
      displayName: latest.displayName,
      branch: latest.branch,
    });
  };
  const included = new Set(deletable);
  return {
    sessions: deletable.map(snapshot),
    skipped: [...selected].filter((item) => !included.has(item)).map(snapshot),
  };
}

export function BulkDeleteReview({
  candidate: { sessions, skipped },
  identity,
  label,
  isCurrent,
  workspace,
}: {
  candidate: BulkDeleteCandidate;
  identity: (session: Session) => string;
  label: (session: Session) => string;
  isCurrent: (session: Session) => boolean;
  workspace: (session: Session) => string | undefined;
}) {
  const { t } = useI18n();
  const group = (entries: readonly Session[], blocked: boolean) => {
    const title = t(blocked ? 'sidebar.deleteSkipped' : 'sidebar.delete');
    return (
      <>
        <strong>
          {title} · {entries.length}
        </strong>
        <ul aria-label={title}>
          {entries.map((session) => (
            <li key={identity(session)}>
              <span className={styles.selectionLabel}>
                <span>{label(session)}</span>
                <SelectionContext
                  session={session}
                  current={isCurrent(session)}
                  workspace={workspace(session)}
                  blocked={blocked}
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
          {t('sidebar.bulkDeleteSkippedNote', { count: skipped.length })}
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
        {skipped.length > 0 && group(skipped, true)}
      </div>
    </>
  );
}
