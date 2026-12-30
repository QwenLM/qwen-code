/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context.js';
import type { TurnOutputOpenRequest } from '../artifacts/TurnOutputs';
import { getToolFilePath } from '../artifacts/turnOutputSelectors';
import { Button } from '../ui/button';
import { ToolFilePreviewButton } from './ToolFilePreviewButton';
import styles from './ToolFileRollup.module.css';

function editPath(tool: ACPToolCall) {
  const path = getToolFilePath(tool);
  if (
    typeof path !== 'string' ||
    !path ||
    path.trim() !== path ||
    /[\r\n\0]/.test(path)
  )
    return;
  const raw = tool.rawOutput as { filePath?: unknown } | undefined;
  const targets = [
    tool.args?.file_path,
    tool.args?.filePath,
    tool.args?.path,
    raw?.filePath,
    ...(tool.locations ?? []).map((location) => location.file),
    ...(tool.content ?? []).map((block) => block.path),
  ];
  if (targets.some((target) => target != null && target !== path)) return;
  // A diff block alone may carry only the producer's fileName fallback.
  if (
    !tool.args?.file_path &&
    !tool.args?.filePath &&
    !tool.args?.path &&
    !raw?.filePath &&
    !tool.locations?.length &&
    !/[/\\]/.test(path)
  )
    return;
  return path;
}

export function ToolFileRollup({
  tools,
  isEdit,
  reveal,
  workspaceCwd,
  onOpen,
}: {
  tools: ACPToolCall[];
  isEdit: (name: string) => boolean;
  reveal: (id: string) => void;
  workspaceCwd?: string;
  onOpen?: (request: TurnOutputOpenRequest) => void;
}) {
  const { t } = useI18n();
  const workspace = useOptionalWorkspaceRuntime();
  if (!workspace) return null;
  const files = new Map<string, ACPToolCall[]>();
  const seen = new Set<string>();
  for (const tool of tools) {
    if (
      tool.status !== 'completed' ||
      tool.wasCancelled ||
      tool.backgroundResultPending ||
      !tool.callId.trim() ||
      seen.has(tool.callId)
    )
      return null;
    seen.add(tool.callId);
    if (
      !isEdit(tool.toolName) ||
      tool.parentToolCallId ||
      (tool.agentPath && tool.agentPath !== '/root')
    )
      continue;
    const path = editPath(tool);
    if (!path) continue;
    const calls = files.get(path);
    if (calls) calls.push(tool);
    else files.set(path, [tool]);
  }
  return Array.from(
    files,
    ([path, calls]) =>
      calls.length > 1 && (
        <div key={path} role="group" aria-label={path} className={styles.file}>
          <bdi dir="ltr" className={styles.path}>
            {path}
          </bdi>
          <span>{t('toolFileRollup.count', { count: calls.length })}</span>
          {calls.map((call, index) => (
            <Button
              key={call.callId}
              type="button"
              variant="outline"
              size="xs"
              aria-label={t('toolFileRollup.open', { index: index + 1, path })}
              onClick={(event) => {
                reveal(call.callId);
                const rows =
                  event.currentTarget.parentElement?.parentElement?.querySelectorAll<HTMLElement>(
                    ':scope > [data-transcript-tool-call-id]',
                  );
                Array.from(rows ?? [])
                  .find(
                    (row) => row.dataset.transcriptToolCallId === call.callId,
                  )
                  ?.querySelector<HTMLElement>('[role="button"][aria-expanded]')
                  ?.focus();
              }}
            >
              #{index + 1}
            </Button>
          ))}
          <ToolFilePreviewButton
            tool={calls[0]}
            workspaceCwd={workspaceCwd}
            onOpen={onOpen}
          />
        </div>
      ),
  );
}
