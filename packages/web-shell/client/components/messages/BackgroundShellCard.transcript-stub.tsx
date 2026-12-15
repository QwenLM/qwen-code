/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall } from '../../adapters/types';
import { backgroundShellTaskId } from '../../adapters/toolClassification';
import { useI18n } from '../../i18n';
import { sanitizeControlChars } from './toolFormatting';

function parseStubMeta(tool: ACPToolCall) {
  const taskId = backgroundShellTaskId(tool);
  if (!taskId) return;
  const raw = typeof tool.rawOutput === 'string' ? tool.rawOutput.trim() : '';
  const legacy = raw.startsWith('Background shell started');
  const pid =
    /\(pid\s*(\d+)\)/i.exec(raw)?.[1] ??
    (legacy ? /^pid:\s*(\d+)/im.exec(raw)?.[1] : undefined);
  const outputFile = legacy
    ? /^(?:output file|Output snapshot[^:]*):\s*(.+)$/im.exec(raw)?.[1]?.trim()
    : undefined;
  return { taskId, pid, outputFile };
}

export function BackgroundShellSummaryBadge({
  tool,
}: {
  tool: ACPToolCall;
  documentMode?: boolean;
}) {
  const { t } = useI18n();
  const taskId = backgroundShellTaskId(tool);
  if (!taskId) return null;
  return `${t('tasks.kind.shell')} · ${taskId}`;
}

export function BackgroundShellCard({
  tool,
}: {
  tool: ACPToolCall;
  documentMode?: boolean;
}) {
  const { t } = useI18n();
  const meta = parseStubMeta(tool);
  if (!meta) return null;
  const head = `${t('tasks.kind.shell')} · ${meta.taskId}${
    meta.pid ? ` · ${t('tasks.detail.pid')} ${meta.pid}` : ''
  }`;
  return (
    <>
      <div>{head}</div>
      {meta.outputFile && (
        <div>
          {t('tasks.detail.outputFile')}:{' '}
          {sanitizeControlChars(meta.outputFile)}
        </div>
      )}
    </>
  );
}
