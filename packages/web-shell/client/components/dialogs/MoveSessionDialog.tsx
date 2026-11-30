/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { DialogShell } from './DialogShell';

interface MoveSessionDialogProps {
  targets: readonly DaemonWorkspaceCapability[];
  busy: boolean;
  error?: string;
  onSubmit: (targetCwd: string) => void;
  onClose: () => void;
}

export function MoveSessionDialog({
  targets,
  busy,
  error,
  onSubmit,
  onClose,
}: MoveSessionDialogProps) {
  const { t } = useI18n();
  return (
    <DialogShell
      title={t('sidebar.moveToWorkspace')}
      subtitle={t('sidebar.moveToWorkspaceHint')}
      size="sm"
      onClose={onClose}
      aria-busy={busy}
    >
      <div className="flex flex-col gap-2">
        {targets.map((target) => (
          <Button
            key={target.cwd}
            type="button"
            variant="outline"
            className="h-auto justify-start py-2 text-left"
            disabled={busy}
            onClick={() => onSubmit(target.cwd)}
          >
            <span className="flex min-w-0 flex-col">
              <span className="truncate">
                {target.displayName || target.cwd}
              </span>
              {target.displayName && (
                <span className="truncate text-xs text-muted-foreground">
                  {target.cwd}
                </span>
              )}
            </span>
          </Button>
        ))}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
    </DialogShell>
  );
}
