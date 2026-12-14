/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall } from '../../adapters/types';
import { backgroundShellTaskId } from '../../adapters/toolClassification';
import { useI18n } from '../../i18n';

const PID_RE = /\bpid:\s*(\d+)/i;
const FILE_RE = /^(?:output file|Output snapshot[^:]*):\s*(.+)$/im;

export function BackgroundShellSummaryBadge(_props: {
  tool: ACPToolCall;
  documentMode?: boolean;
}) {
  return null;
}

export function BackgroundShellCard({
  tool,
}: {
  tool: ACPToolCall;
  documentMode?: boolean;
}) {
  const { t } = useI18n();
  const id = backgroundShellTaskId(tool);
  if (!id) return null;
  const raw = typeof tool.rawOutput === 'string' ? tool.rawOutput : '';
  const pid = PID_RE.exec(raw)?.[1];
  const file = FILE_RE.exec(raw)?.[1]?.trim();
  const head = `${t('tasks.kind.shell')} · ${id}${pid ? ` · ${t('tasks.detail.pid')} ${pid}` : ''}`;
  return (
    <div>
      {file ? `${head}\n${t('tasks.detail.outputFile')}: ${file}` : head}
    </div>
  );
}
