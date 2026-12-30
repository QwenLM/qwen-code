/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isSubAgentToolCall } from '../../adapters/toolClassification';
import type { ACPToolCall } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { shellOutcome } from './ShellHistory';
import { isShellToolName } from './toolFormatting';
import styles from './ToolIssue.module.css';

export function collectToolIssues(tools: ACPToolCall[], shellLink: boolean) {
  let first: string | undefined;
  let failed = 0;
  let cancelled = 0;
  let timedOut = 0;
  for (const tool of tools) {
    if (isSubAgentToolCall(tool)) continue;
    const shell = isShellToolName(tool.toolName);
    const state = shell
      ? shellOutcome(tool)
      : tool.wasCancelled
        ? 'cancelled'
        : tool.status;
    if (state === 'cancelled') cancelled++;
    else if (state === 'failed' || state === 'timed_out') {
      if (shell && shellLink) continue;
      const raw = tool.rawOutput;
      if (
        state === 'timed_out' ||
        (!shell &&
          raw &&
          typeof raw === 'object' &&
          'outcome' in raw &&
          raw.outcome === 'timed_out')
      )
        timedOut++;
      else failed++;
    } else continue;
    first ??= tool.callId;
  }
  return first === undefined
    ? undefined
    : { first, failed, cancelled, timedOut };
}

export function ToolIssue({
  issue,
  counted,
  reveal,
}: {
  issue: NonNullable<ReturnType<typeof collectToolIssues>>;
  counted: boolean;
  reveal: (callId: string) => void;
}) {
  const { t } = useI18n();
  const { first, failed, cancelled, timedOut } = issue;
  const parts = [];
  if (!counted && failed)
    parts.push(t('runningCommands.history.failed', { count: failed }));
  if (!counted && cancelled)
    parts.push(t('runningCommands.history.cancelled', { count: cancelled }));
  if (!counted && timedOut)
    parts.push(t('toolGroup.issue.timeout', { count: timedOut }));
  parts.push(t('toolGroup.issue.first'));
  return (
    <button
      type="button"
      className={styles.action}
      onClick={() => reveal(first)}
    >
      {parts.join(' · ')}
    </button>
  );
}
