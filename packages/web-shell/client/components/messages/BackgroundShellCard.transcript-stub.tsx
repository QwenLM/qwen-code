/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { sanitizeControlChars } from './toolFormatting';
import { parseBackgroundShellMeta } from './backgroundShellMeta';

export function BackgroundShellSummaryBadge({ tool }: { tool: ACPToolCall }) {
  const { t } = useI18n();
  const meta = parseBackgroundShellMeta(tool);
  return meta ? `${t('tasks.kind.shell')} · ${meta.taskId}` : null;
}

export function BackgroundShellCard({ tool }: { tool: ACPToolCall }) {
  const { t } = useI18n();
  const meta = parseBackgroundShellMeta(tool);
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
