import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { DialogShell } from '../dialogs/DialogShell';
import { Button } from '../ui/button';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedSessionHooks,
} from './managed-agent-provider';

type Reader = NonNullable<ManagedAgentProvider['hooks']>;
type Hook = ManagedSessionHooks['catalogs'][number]['hooks'][number];
interface IndexedHook {
  readonly key: string;
  readonly hook: Hook;
}

export function ManagedSessionHooksDialog({
  reader,
  session,
  clientId,
  onClose,
}: {
  reader: Reader;
  session: ManagedAgentSessionSummary;
  clientId: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { sessionId } = session;
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<
    IndexedHook[] | 'loading' | 'error' | JavaManagedAgentHttpError
  >('loading');
  useEffect(() => {
    const controller = new AbortController();
    setResult('loading');
    void reader
      .list(sessionId, { clientId, signal: controller.signal })
      .then((catalog) => {
        if (controller.signal.aborted) return;
        if (
          catalog?.object !== 'agent.hook_catalog' ||
          catalog.session_id !== sessionId ||
          !Array.isArray(catalog.catalogs) ||
          catalog.catalogs.some((entry) => !Array.isArray(entry?.hooks))
        ) {
          setResult('error');
          return;
        }
        const hooks = catalog.catalogs.flatMap((entry, catalogIndex) =>
          entry.hooks.map((hook, hookIndex) => ({
            key: `${catalogIndex}:${hook?.hook_id ?? ''}:${hookIndex}`,
            hook,
          })),
        );
        if (
          hooks.some(
            ({ hook }) =>
              typeof hook?.hook_id !== 'string' ||
              typeof hook.event_name !== 'string' ||
              typeof hook.type !== 'string' ||
              (hook.matcher !== undefined && typeof hook.matcher !== 'string'),
          )
        ) {
          setResult('error');
          return;
        }
        setResult(hooks);
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) {
          setResult(
            failure instanceof JavaManagedAgentHttpError ? failure : 'error',
          );
        }
      });
    return () => controller.abort();
  }, [reader, sessionId, clientId, attempt]);

  return (
    <DialogShell
      title={`${t('workspaceHooks.title')} · ${session.title}`}
      onClose={onClose}
    >
      {result === 'loading' ? (
        <p role="status">{t('workspaceHooks.loading')}</p>
      ) : result === 'error' || result instanceof JavaManagedAgentHttpError ? (
        <div className="flex items-center justify-between gap-3">
          <div role="alert" className="min-w-0">
            <p>{t('hooks.loadFailed')}</p>
            {result instanceof JavaManagedAgentHttpError && (
              <p className="break-words text-xs text-muted-foreground">
                {t('managed.errorDetails', {
                  status: result.status,
                  code: result.code,
                  requestId: result.requestId ?? '',
                })}
              </p>
            )}
          </div>
          <Button
            variant="outline"
            onClick={() => setAttempt((value) => value + 1)}
          >
            {t('common.retry')}
          </Button>
        </div>
      ) : result.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('common.noResults')}</p>
      ) : (
        <ul className="divide-y divide-border text-sm">
          {result.map(({ key, hook }) => (
            <li key={key} className="space-y-1 py-2">
              <p className="break-all font-medium">{hook.hook_id}</p>
              <p className="break-words text-muted-foreground">
                {hook.event_name} · {hook.type}
              </p>
              {hook.matcher && (
                <code className="break-all text-xs">{hook.matcher}</code>
              )}
            </li>
          ))}
        </ul>
      )}
    </DialogShell>
  );
}
