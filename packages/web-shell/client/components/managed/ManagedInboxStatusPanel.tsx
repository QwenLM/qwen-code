import { useI18n } from '../../i18n';
import { ManagedPendingActionsHeader } from './ManagedPendingActionsHeader';
import type { ManagedActionsState } from './use-managed-actions';

export function ManagedInboxStatusPanel({
  inbox,
  session,
}: {
  inbox: Pick<ManagedActionsState, 'inboxStatus' | 'actions' | 'select'>;
  session?: string;
}) {
  const { t } = useI18n();
  if (!inbox.inboxStatus) return null;
  return (
    <div className="max-h-[30vh] shrink-0 overflow-y-auto px-3 py-2">
      {inbox.inboxStatus === 'loading' ? (
        <p role="status" className="text-sm">
          {t('common.loading')}
        </p>
      ) : (
        <p role="alert" className="text-sm text-destructive">
          {t('sessionsOverview.fleet.inboxUnavailable')}
        </p>
      )}
      {inbox.actions.length > 0 && (
        <ManagedPendingActionsHeader
          actions={inbox.actions}
          selectedAction={undefined}
          sessionId={session}
          onSelect={inbox.select}
        />
      )}
    </div>
  );
}
