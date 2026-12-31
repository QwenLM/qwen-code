/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState, type ComponentProps } from 'react';
import {
  useConnection,
  useDaemonSessionOwnerGuard,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { SessionOverviewPanel } from './components/LazyPages';
import { PageBoundary } from './components/PageBoundary';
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
    !managedMode &&
    parent?.owner.isCurrent() &&
    parent.sessionId === sessionId &&
    parent.workspaceCwd === workspaceCwd &&
    (!lockedWorkspaceCwd || lockedWorkspaceCwd === parent.workspaceCwd);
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
  const openRef = useRef(true);
  useEffect(() => {
    openRef.current = true;
    return () => {
      openRef.current = false;
    };
  }, []);
  return (
    <Dialog open onOpenChange={close}>
      <DialogContent
        aria-describedby={undefined}
        showCloseButton={false}
        className="flex flex-col overflow-hidden sm:max-w-5xl"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!parent.owner.isCurrent()) {
            onReturnFocus?.();
            return;
          }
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
        <PageBoundary onBack={close}>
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
              return onOpenSession(...args);
            }}
            onOpenSessionInPanel={
              onOpenSessionInPanel &&
              ((target) => {
                onOpenSessionInPanel(target, {
                  isCurrent: () => openRef.current,
                  onOpened: close,
                });
              })
            }
          />
        </PageBoundary>
      </DialogContent>
    </Dialog>
  );
}
