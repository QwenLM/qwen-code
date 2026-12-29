/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import {
  useWorkspaceActions,
  type DaemonScheduledTask,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';

export function PrLifecycleControls({
  task,
  workspaceId,
  reload,
  onError,
  onOpenSession,
}: {
  task: DaemonScheduledTask;
  workspaceId?: string;
  reload: () => void;
  onError: (error: unknown, fallback: string) => void;
  onOpenSession?: () => void;
}) {
  const { changePrLifecycle } = useWorkspaceActions();
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const link = task.lifecycle;
  if (!link || !changePrLifecycle) return null;
  const labels = {
    link: t('prLinks.lifecycle.link'),
    pause: t('prLinks.lifecycle.pause'),
    resume: t('prLinks.lifecycle.resume'),
    stop: t('prLinks.lifecycle.stop'),
  };
  const roleLabel =
    link.role === 'verify' ? t('prLinks.role.verify') : t('prLinks.role.fix');
  const handDisabled =
    task.enabled === false &&
    link.state !== 'paused' &&
    link.state !== 'closed' &&
    link.state !== 'merged';
  const stateLabel = handDisabled
    ? t('prLinks.state.disabled')
    : link.state === 'active'
      ? t('prLinks.state.active')
      : link.state === 'paused'
        ? t('prLinks.state.paused')
        : link.state === 'closed'
          ? t('prLinks.state.closed')
          : link.state === 'merged'
            ? t('prLinks.state.merged')
            : t('prLinks.lifecycle.unlinked');
  const button = (action: keyof typeof labels) => (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className="min-h-8 pointer-coarse:min-h-11"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await changePrLifecycle(task, action, workspaceId);
        } catch (error) {
          // The route answers 409 for an unavailable live owner too, so the
          // code — not the status — identifies the stale-revision race whose
          // daemon text is English-only.
          onError(
            error instanceof DaemonHttpError &&
              (error.body as { code?: string } | null)?.code ===
                'pr_lifecycle_stale_revision'
              ? new Error(t('prLinks.lifecycle.stale'))
              : error,
            labels[action],
          );
        } finally {
          setBusy(false);
          reload();
        }
      }}
    >
      {labels[action]}
    </Button>
  );
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm min-w-0">
      <span className="min-w-0 break-words">
        {roleLabel} · {link.repo}#{link.pr} · {task.id} {stateLabel}
      </span>
      {!link.state && !handDisabled && button('link')}
      {link.state === 'active' && !handDisabled && button('pause')}
      {link.state === 'paused' && button('resume')}
      {link.state && button('stop')}
      {onOpenSession && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-8 pointer-coarse:min-h-11"
          disabled={busy || handDisabled}
          aria-label={`${t('autofixPrWatches.openSession')} ${task.id}`}
          onClick={onOpenSession}
        >
          {t('autofixPrWatches.openSession')}
        </Button>
      )}
    </div>
  );
}
