import { useCallback } from 'react';
import { XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { TokenUsagePanel } from '../artifacts/TokenUsagePanel';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog';
import type { ManagedDiagnosticsProvider } from './managed-agent-provider';
import { managedDiagnosticsToUsagePanelSnapshot } from './managed-usage-stats';

export function ManagedUsageTimePanel({
  diagnostics,
  clientId,
  sessionId,
  wide,
  running,
  refreshSignal,
  onClose,
  restoreFocus,
}: {
  diagnostics: ManagedDiagnosticsProvider;
  clientId: string;
  sessionId: string;
  wide: boolean;
  running: boolean;
  refreshSignal: string;
  onClose: () => void;
  restoreFocus: () => void;
}) {
  const { t } = useI18n();
  const loadStats = useCallback(
    async (id: string, signal?: AbortSignal) => {
      const request = { clientId, signal, includeChildren: true };
      const [stats, activity] = await Promise.all([
        diagnostics.getStatistics(id, request),
        diagnostics.getActivityStatistics?.(id, request),
      ]);
      signal?.throwIfAborted();
      if (stats.sessionId !== id || (activity && activity.sessionId !== id)) {
        throw new Error('Managed diagnostics identity mismatch');
      }
      return managedDiagnosticsToUsagePanelSnapshot(stats, activity, t);
    },
    [clientId, diagnostics, t],
  );
  const body = (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <TokenUsagePanel
        sessionId={sessionId}
        loadStats={loadStats}
        running={running}
        refreshSignal={refreshSignal}
      />
    </div>
  );
  const title = t('tokenUsage.title');
  if (wide) {
    const close = () => {
      onClose();
      restoreFocus();
    };
    return (
      <aside
        data-managed-usage-panel="aside"
        onKeyDown={(event) => {
          if (
            event.key !== 'Escape' ||
            event.defaultPrevented ||
            event.nativeEvent.isComposing ||
            event.nativeEvent.keyCode === 229 ||
            !(event.target instanceof Element) ||
            !event.currentTarget.contains(event.target) ||
            event.target.closest('[role="dialog"], [role="alertdialog"]')
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          close();
        }}
        aria-label={title}
        className="flex min-h-0 min-w-0 flex-col rounded-md border bg-card p-3"
      >
        <header className="flex items-center justify-between">
          <h2 className="text-sm font-medium">{title}</h2>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t('dialog.close')}
            onClick={close}
          >
            <XIcon />
          </Button>
        </header>
        {body}
      </aside>
    );
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        data-managed-usage-panel="dialog"
        aria-describedby={undefined}
        className="flex h-[90dvh] flex-col gap-2 overflow-hidden sm:max-w-[420px]"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreFocus();
        }}
      >
        <DialogTitle className="pe-8">{title}</DialogTitle>
        {body}
      </DialogContent>
    </Dialog>
  );
}
