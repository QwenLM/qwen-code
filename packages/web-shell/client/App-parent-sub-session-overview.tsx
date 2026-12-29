import { Suspense, useEffect, useState, type ComponentProps } from 'react';
import {
  useConnection,
  useDaemonSessionOwnerGuard,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { SessionOverviewPanel } from './components/LazyPages';
import { Button } from './components/ui/button';
import { Dialog, DialogContent, DialogTitle } from './components/ui/dialog';
import { useI18n } from './i18n';

type PanelProps = ComponentProps<typeof SessionOverviewPanel>;

export function useParentSubSessionOverview(
  managedMode: boolean,
  lockedWorkspaceCwd?: string,
) {
  const { sessionId, workspaceCwd, status } = useConnection();
  const guard = useDaemonSessionOwnerGuard();
  const [parent, setParent] = useState<{
    owner: ReturnType<typeof guard.capture>;
    sessionId: string;
    workspaceCwd: string;
    trigger: HTMLButtonElement;
  }>();
  const enabled =
    !managedMode &&
    status === 'connected' &&
    (!lockedWorkspaceCwd || lockedWorkspaceCwd === workspaceCwd);
  const current =
    enabled &&
    parent?.owner.isCurrent() &&
    parent.sessionId === sessionId &&
    parent.workspaceCwd === workspaceCwd;
  useEffect(() => {
    if (parent && !current) setParent(undefined);
  }, [parent, current]);
  return {
    open:
      enabled && sessionId && workspaceCwd
        ? (trigger: HTMLButtonElement) =>
            setParent({
              owner: guard.capture(),
              sessionId,
              workspaceCwd,
              trigger,
            })
        : undefined,
    dialog:
      current && parent
        ? { parent, close: () => setParent(undefined) }
        : undefined,
  };
}

export function ParentSubSessionOverview({
  parent,
  close,
  tasks,
  refresh,
  workspaceCwd,
  onOpenSession,
  onOpenSessionInPanel,
  onReturnFocus,
}: NonNullable<ReturnType<typeof useParentSubSessionOverview>['dialog']> &
  Pick<NonNullable<PanelProps['parentScope']>, 'tasks' | 'refresh'> &
  Pick<
    PanelProps,
    'workspaceCwd' | 'onOpenSession' | 'onOpenSessionInPanel'
  > & {
    onReturnFocus?: () => void;
  }) {
  const { t } = useI18n();
  return (
    <Dialog open onOpenChange={close}>
      <DialogContent
        aria-describedby={undefined}
        showCloseButton={false}
        className="flex flex-col overflow-hidden sm:max-w-5xl"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!parent.owner.isCurrent()) return;
          if (parent.trigger.isConnected) {
            parent.trigger.focus({ preventScroll: true });
            return;
          }
          onReturnFocus?.();
        }}
      >
        <div className="flex items-center gap-3">
          <Button variant="outline" size="sm" onClick={close}>
            {t('common.back')}
          </Button>
          <DialogTitle>{t('environment.subSessions')}</DialogTitle>
        </div>
        <Suspense fallback={null}>
          <SessionOverviewPanel
            parentScope={{
              sessionId: parent.sessionId,
              workspaceCwd: parent.workspaceCwd,
              tasks,
              refresh,
            }}
            workspaceCwd={workspaceCwd}
            includeOtherWorkspaces={!workspaceCwd}
            manageLiveState={false}
            onOpenSession={(...args) => {
              close();
              onOpenSession(...args);
            }}
            onOpenSessionInPanel={
              onOpenSessionInPanel &&
              ((target) => {
                close();
                onOpenSessionInPanel(target);
              })
            }
          />
        </Suspense>
      </DialogContent>
    </Dialog>
  );
}
