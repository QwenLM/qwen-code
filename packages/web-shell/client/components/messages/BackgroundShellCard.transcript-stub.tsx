/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall } from '../../adapters/types';
import { backgroundShellTaskId } from '../../adapters/toolClassification';
import { useI18n } from '../../i18n';
import { parseBackgroundShellMeta } from './backgroundShellMeta';

export function BackgroundShellSummaryBadge({
  tool,
}: {
  tool: ACPToolCall;
  documentMode?: boolean;
}) {
  const { t } = useI18n();
  const taskId = backgroundShellTaskId(tool);
  if (!taskId) return null;
  return (
    <span data-testid="bg-shell-summary-badge">
      {t('tasks.kind.shell')} · {taskId}
    </span>
  );
}

export function BackgroundShellCard({
  tool,
}: {
  tool: ACPToolCall;
  documentMode?: boolean;
}) {
  const { t } = useI18n();
  const meta = parseBackgroundShellMeta(tool);
  if (!meta) return null;
  const head = `${t('tasks.kind.shell')} · ${meta.taskId}${meta.pid ? ` · ${t('tasks.detail.pid')} ${meta.pid}` : ''}`;
  return (
    <div data-testid="bg-shell-card" data-bg-shell-mode="document">
      {meta.outputFile
        ? `${head}\n${t('tasks.detail.outputFile')}: ${meta.outputFile}`
        : head}
    </div>
  );
}
