/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { backgroundShellTaskId } from '../../adapters/toolClassification';

export function BackgroundShellSummaryBadge({ tool }: { tool: ACPToolCall }) {
  const { t } = useI18n();
  const taskId = backgroundShellTaskId(tool);
  return taskId ? `${t('tasks.kind.shell')} · ${taskId}` : null;
}

export function BackgroundShellCard({ tool }: { tool: ACPToolCall }) {
  const { t } = useI18n();
  const taskId = backgroundShellTaskId(tool);
  return taskId ? <div>{`${t('tasks.kind.shell')} · ${taskId}`}</div> : null;
}
