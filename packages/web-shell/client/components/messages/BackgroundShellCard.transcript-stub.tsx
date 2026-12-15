/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall } from '../../adapters/types';
import { backgroundShellTaskId } from '../../adapters/toolClassification';
import { useI18n } from '../../i18n';
import { sanitizeControlChars } from './toolFormatting';

export function BackgroundShellSummaryBadge({ tool }: { tool: ACPToolCall }) {
  const { t } = useI18n();
  const taskId = backgroundShellTaskId(tool);
  return taskId ? `${t('tasks.kind.shell')} · ${taskId}` : null;
}

export function BackgroundShellCard({ tool }: { tool: ACPToolCall }) {
  const { t } = useI18n();
  const taskId = backgroundShellTaskId(tool);
  if (!taskId) return null;
  const raw = typeof tool.rawOutput === 'string' ? tool.rawOutput.trim() : '';
  const pidMatch = /\(pid\s*(\d+)\)|^pid:\s*(\d+)/im.exec(raw);
  const pid = pidMatch?.[1] ?? pidMatch?.[2];
  const outputFile = /^(?:output file|Output snapshot[^:]*):\s*(.+)$/im
    .exec(raw)?.[1]
    ?.trim();
  return (
    <>
      <div>
        {t('tasks.kind.shell')} · {taskId}
        {pid ? ` · ${t('tasks.detail.pid')} ${pid}` : ''}
      </div>
      {outputFile && (
        <div>
          {t('tasks.detail.outputFile')}: {sanitizeControlChars(outputFile)}
        </div>
      )}
    </>
  );
}
