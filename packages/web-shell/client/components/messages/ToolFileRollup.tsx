/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { useToolRevealFollowPause } from '../../toolRevealContext';
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context.js';
import type { TurnOutputOpenRequest } from '../artifacts/TurnOutputs';
import { getExactToolFilePath } from '../artifacts/turnOutputSelectors';
import { Button } from '../ui/button';
import { ToolFilePreviewButton } from './ToolFilePreviewButton';
import { sanitizeControlChars } from './toolFormatting';
import styles from './ToolFileRollup.module.css';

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
  const pauseFollow = useToolRevealFollowPause();
  const workspace = useOptionalWorkspaceRuntime();
  if (!workspace) return null;
  const files = new Map<string, ACPToolCall[]>();
  const seen = new Set<string>();
  for (const tool of tools) {
    if (
      (tool.status !== 'completed' && tool.status !== 'failed') ||
      tool.backgroundResultPending ||
      !tool.callId.trim() ||
      seen.has(tool.callId)
    )
      return null;
    seen.add(tool.callId);
    if (
      tool.status === 'failed' ||
      tool.wasCancelled ||
      !isEdit(tool.toolName) ||
      tool.parentToolCallId ||
      (tool.agentPath && tool.agentPath !== '/root')
    )
      continue;
    const path = getExactToolFilePath(tool);
    if (!path) continue;
    const calls = files.get(path);
    if (calls) calls.push(tool);
    else files.set(path, [tool]);
  }
  // Escape literal backslashes only when this index needs escape notation.
  const repeated = Array.from(files).filter(([, calls]) => calls.length > 1);
  const escapePaths = repeated.some(
    ([path]) => path.includes('\t') || sanitizeControlChars(path) !== path,
  );
  return repeated.map(([path, calls]) => {
    const label = escapePaths
      ? sanitizeControlChars(
          path.replaceAll('\\', '\\\\').replaceAll('\t', '\\t'),
        )
      : path;
    return (
      <div key={path} role="group" aria-label={label} className={styles.file}>
        <bdi dir="ltr" className={styles.path}>
          {label}
        </bdi>
        <span>{t('toolFileRollup.count', { count: calls.length })}</span>
        {calls.map((call, index) => (
          <Button
            key={call.callId}
            type="button"
            variant="outline"
            size="xs"
            aria-label={`#${index + 1} · ${t('toolFileRollup.open', { index: index + 1, path: label })}`}
            onClick={(event) => {
              const group = event.currentTarget.parentElement?.parentElement;
              pauseFollow?.();
              reveal(call.callId);
              requestAnimationFrame(() => {
                const target = Array.from(
                  group?.querySelectorAll<HTMLElement>(
                    ':scope > [data-transcript-tool-call-id]',
                  ) ?? [],
                ).find(
                  (row) => row.dataset.transcriptToolCallId === call.callId,
                );
                target
                  ?.querySelector<HTMLElement>('[role="button"][aria-expanded]')
                  ?.focus({ preventScroll: true });
                target?.scrollIntoView({ block: 'center' });
              });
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
    );
  });
}
