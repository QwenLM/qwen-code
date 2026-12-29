/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useState, type RefObject } from 'react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { SearchIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import type { SessionMoveTarget } from '../../utils/session-move-targets';
import { workspaceLabel } from '../../utils/workspace';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { DialogShell } from './DialogShell';

type MoveDialogTarget = DaemonWorkspaceCapability | SessionMoveTarget;

function resolveTargetLabel(target: MoveDialogTarget): string {
  return 'label' in target ? target.label : workspaceLabel(target);
}

interface MoveSessionDialogProps {
  targets: readonly MoveDialogTarget[];
  busy: boolean;
  error?: string;
  sessionCount?: number;
  skippedCount?: number;
  hasWorktreeSession?: boolean;
  modalRestoreFocusRef?: RefObject<HTMLElement | null>;
  onSubmit: (targetCwd: string) => void;
  onClose: () => void;
}

export function MoveSessionDialog({
  targets,
  busy,
  error,
  sessionCount,
  skippedCount,
  hasWorktreeSession,
  modalRestoreFocusRef,
  onSubmit,
  onClose,
}: MoveSessionDialogProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const normalizedQuery = query.trim().toLowerCase();
  const filteredTargets = useMemo(() => {
    if (!normalizedQuery) return targets;
    return targets.filter((target) => {
      const label = resolveTargetLabel(target).toLowerCase();
      return (
        label.includes(normalizedQuery) ||
        target.cwd.toLowerCase().includes(normalizedQuery)
      );
    });
  }, [normalizedQuery, targets]);

  const title =
    sessionCount !== undefined && sessionCount > 1
      ? t('sidebar.moveToWorkspaceBulkTitle', { count: sessionCount })
      : t('sidebar.moveToWorkspace');
  const subtitle = hasWorktreeSession
    ? t('sidebar.moveToWorkspaceWorktreeHint')
    : t('sidebar.moveToWorkspaceHint');

  return (
    <DialogShell
      title={title}
      subtitle={subtitle}
      size="sm"
      modalRestoreFocusRef={modalRestoreFocusRef}
      onClose={onClose}
      aria-busy={busy}
    >
      <div className="flex flex-col gap-2">
        <div className="relative">
          <SearchIcon
            className="pointer-events-none absolute top-1/2 start-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('sidebar.moveToWorkspaceSearchPlaceholder')}
            aria-label={t('sidebar.moveToWorkspaceSearchPlaceholder')}
            className="h-8 ps-8 text-sm"
            disabled={busy}
            data-web-shell-move-session-search=""
          />
        </div>
        {skippedCount !== undefined && skippedCount > 0 && (
          <p className="text-xs text-muted-foreground">
            {t('sidebar.moveToWorkspaceBulkSkippedNote', {
              count: skippedCount,
            })}
          </p>
        )}
        <div className="flex max-h-64 flex-col gap-1.5 overflow-y-auto">
          {filteredTargets.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">
              {t('sidebar.moveToWorkspaceNoMatches')}
            </p>
          ) : (
            filteredTargets.map((target) => (
              <Button
                key={target.cwd}
                type="button"
                variant="outline"
                className="h-auto justify-start py-2 text-left"
                disabled={busy}
                onClick={() => onSubmit(target.cwd)}
              >
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{resolveTargetLabel(target)}</span>
                  <span className="truncate text-xs text-muted-foreground">
                    {target.cwd}
                  </span>
                </span>
              </Button>
            ))
          )}
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
    </DialogShell>
  );
}
