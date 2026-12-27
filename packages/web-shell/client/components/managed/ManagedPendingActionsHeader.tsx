import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import type { ManagedAgentPendingAction } from './managed-agent-provider';
import { managedActionKey } from './use-managed-actions';
import pageStyles from './ManagedSessionsPage.module.css';

interface ManagedPendingActionsHeaderProps {
  actions: readonly ManagedAgentPendingAction[];
  selectedAction: ManagedAgentPendingAction | undefined;
  sessionId: string | undefined;
  onSelect: (action: ManagedAgentPendingAction) => void;
}

/**
 * Compact header for pending Managed approvals/questions. Renders a single-row
 * summary strip when the sole pending action is selected to preserve vertical
 * transcript room; otherwise the stacked selector keeps an unselected action
 * readable.
 */
export function ManagedPendingActionsHeader({
  actions,
  selectedAction,
  sessionId,
  onSelect,
}: ManagedPendingActionsHeaderProps) {
  const { t } = useI18n();
  const single = actions.length === 1 && selectedAction !== undefined;
  return (
    <>
      <section
        aria-label={t('managed.actions.title')}
        className={
          single ? pageStyles.singlePendingActionBar : 'mb-2 space-y-1.5'
        }
      >
        <p className="text-xs font-medium text-muted-foreground">
          {t('managed.actions.title')} ({actions.length})
        </p>
        <div
          className={
            single
              ? 'flex min-w-0 flex-wrap items-center gap-1.5'
              : 'flex max-h-28 flex-wrap gap-1.5 overflow-y-auto'
          }
        >
          {actions.map((action) => {
            const selected =
              selectedAction !== undefined &&
              managedActionKey(action) === managedActionKey(selectedAction);
            return (
              <Button
                key={managedActionKey(action)}
                type="button"
                size={single ? 'sm' : 'default'}
                variant={selected ? 'secondary' : 'outline'}
                aria-pressed={selected}
                className={
                  single
                    ? 'h-auto max-w-full items-center gap-x-2 overflow-hidden whitespace-nowrap py-1 text-start text-xs'
                    : 'h-auto max-w-full flex-col items-start whitespace-normal py-1.5 text-start text-xs'
                }
                onClick={() => onSelect(action)}
              >
                <span className="shrink-0 text-xs text-muted-foreground">
                  {action.sessionId === sessionId
                    ? t('managed.actions.root')
                    : t('managed.actions.child', {
                        session: action.sessionId,
                      })}{' '}
                  ·{' '}
                  {t(
                    action.kind === 'question'
                      ? 'managed.actions.question'
                      : 'managed.actions.permission',
                  )}
                </span>
                <span className="min-w-0 truncate">
                  {action.kind === 'question'
                    ? action.questions[0]?.prompt
                    : action.toolName}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {Date.now() >= action.expiresAt
                    ? t('managed.actions.expired')
                    : t('managed.actions.expires', {
                        time: new Date(action.expiresAt).toLocaleString(),
                      })}
                </span>
              </Button>
            );
          })}
        </div>
      </section>
      {selectedAction && selectedAction.sessionId !== sessionId && (
        <p className="mb-2 text-sm font-medium">
          {t('managed.actions.childSource')} · {selectedAction?.sessionId}
        </p>
      )}
    </>
  );
}
