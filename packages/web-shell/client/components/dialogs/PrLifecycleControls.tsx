/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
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
}: {
  task: DaemonScheduledTask;
  workspaceId?: string;
  reload: () => void;
  onError: (error: unknown, fallback: string) => void;
}) {
  const { changePrLifecycle } = useWorkspaceActions();
  const { language } = useI18n();
  const [busy, setBusy] = useState(false);
  const link = task.lifecycle;
  if (!link || !changePrLifecycle) return null;
  const zh = language.startsWith('zh');
  const labels = zh
    ? {
        link: '关联任务（PR 关闭或合并时停用）',
        pause: '暂停任务',
        resume: '恢复任务',
        stop: '停用并取消关联',
      }
    : {
        link: 'Link task (disable on close or merge)',
        pause: 'Pause task',
        resume: 'Resume task',
        stop: 'Disable and unlink',
      };
  const button = (action: keyof typeof labels) => (
    <Button
      type="button"
      size="sm"
      variant="outline"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await changePrLifecycle(task, action, workspaceId);
        } catch (error) {
          onError(error, labels[action]);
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
        {link.role} · {link.repo}#{link.pr} · {task.id} {link.state}
      </span>
      {!link.state && button('link')}
      {link.state === 'active' && button('pause')}
      {link.state === 'paused' && button('resume')}
      {link.state && button('stop')}
    </div>
  );
}
