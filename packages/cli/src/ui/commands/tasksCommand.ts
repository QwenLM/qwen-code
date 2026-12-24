/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentTask,
  MonitorTask,
  ShellTask,
} from '@qwen-code/qwen-code-core';
import { buildBackgroundEntryLabel } from '@qwen-code/qwen-code-core/agents/background-tasks.js';
import type { SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import {
  videoDiagnostic,
  videoOperationLabel,
  videoOutputLabel,
} from '../utils/video-task-labels.js';
import { t } from '../../i18n/index.js';
import { formatDuration } from '../utils/formatters.js';
import { stripUnsafeCharacters } from '../utils/textUtils.js';

type TaskEntry = AgentTask | ShellTask | MonitorTask;

function statusLabel(entry: TaskEntry): string {
  switch (entry.kind) {
    case 'agent': {
      // Bind to a local so the `never`-typed default below operates on a
      // narrow-able value. Using `entry.status` directly inside the default
      // hits TS narrowing the whole `entry` to `never` after the case arms
      // exhaust the discriminated union, breaking the `.status` access.
      const status = entry.status;
      switch (status) {
        case 'completed':
          return 'completed';
        case 'failed':
          return `failed: ${entry.error ?? 'unknown error'}`;
        case 'cancelled':
          return 'cancelled';
        case 'paused':
          return entry.resumeBlockedReason
            ? `paused (resume blocked): ${entry.resumeBlockedReason}`
            : 'paused';
        case 'running':
          return 'running';
        default: {
          const _exhaustive: never = status;
          throw new Error(
            `statusLabel(agent): unknown status: ${JSON.stringify(_exhaustive)}`,
          );
        }
      }
    }
    case 'shell': {
      const status = entry.status;
      switch (status) {
        case 'completed':
          return `completed (exit ${entry.exitCode ?? '?'})`;
        case 'failed':
          return `failed: ${entry.error ?? 'unknown error'}`;
        case 'cancelled':
          return 'cancelled';
        case 'running':
          return 'running';
        default: {
          const _exhaustive: never = status;
          throw new Error(
            `statusLabel(shell): unknown status: ${JSON.stringify(_exhaustive)}`,
          );
        }
      }
    }
    case 'monitor': {
      // Append eventCount as a glanceable signal for activity. error (set
      // on `failed` and on auto-stopped `completed`) is included verbatim.
      const events = `${entry.eventCount} event${entry.eventCount === 1 ? '' : 's'}`;
      const status = entry.status;
      switch (status) {
        case 'completed':
          return entry.error
            ? `completed (${entry.error}, ${events})`
            : `completed (exit ${entry.exitCode ?? '?'}, ${events})`;
        case 'failed':
          return `failed: ${entry.error ?? 'unknown error'} (${events})`;
        case 'cancelled':
          return `cancelled (${events})`;
        case 'running':
          return `running (${events})`;
        default: {
          const _exhaustive: never = status;
          throw new Error(
            `statusLabel(monitor): unknown status: ${JSON.stringify(_exhaustive)}`,
          );
        }
      }
    }
    default: {
      const _exhaustive: never = entry;
      throw new Error(
        `statusLabel: unknown TaskEntry kind: ${JSON.stringify(_exhaustive)}`,
      );
    }
  }
}

function taskLabel(entry: TaskEntry): string {
  switch (entry.kind) {
    case 'agent':
      return buildBackgroundEntryLabel(entry);
    case 'shell':
      return entry.command;
    case 'monitor':
      return entry.description;
    default: {
      const _exhaustive: never = entry;
      throw new Error(
        `taskLabel: unknown TaskEntry kind: ${JSON.stringify(_exhaustive)}`,
      );
    }
  }
}

function taskId(entry: TaskEntry): string {
  switch (entry.kind) {
    case 'agent':
      return entry.agentId;
    case 'shell':
      return entry.shellId;
    case 'monitor':
      return entry.monitorId;
    default: {
      const _exhaustive: never = entry;
      throw new Error(
        `taskId: unknown TaskEntry kind: ${JSON.stringify(_exhaustive)}`,
      );
    }
  }
}

function taskOutputPath(entry: TaskEntry): string | undefined {
  switch (entry.kind) {
    case 'agent':
    case 'shell':
      return entry.outputFile;
    case 'monitor':
      // Monitors stream to the agent via task_notification rather than a
      // file on disk — no output path to surface here.
      return undefined;
    default: {
      const _exhaustive: never = entry;
      throw new Error(
        `taskOutputPath: unknown TaskEntry kind: ${JSON.stringify(_exhaustive)}`,
      );
    }
  }
}

export const tasksCommand: SlashCommand = {
  name: 'tasks',
  get description() {
    return t(
      'List background tasks (text dump — interactive dialog opens via the footer pill)',
    );
  },
  kind: CommandKind.BUILT_IN,
  // Kept on all three modes: the interactive dialog (reachable via ↓ +
  // Enter on the footer Background tasks pill) is the richer surface
  // when a TTY is available, but `non_interactive` and `acp` consumers
  // (headless `-p`, IDE bridges, SDK) have no dialog and rely on this
  // text dump as the only way to inspect background task state. See the
  // interactive-mode hint at the top of the output for the soft redirect.
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  canRunDuringStreaming: true,
  action: async (context, args) => {
    const { config } = context.services;
    if (!config) {
      return {
        type: 'message' as const,
        messageType: 'error' as const,
        content: 'Config not available.',
      };
    }

    const manager = config.getVideoTaskManager?.();
    const videos = manager?.list() ?? [];
    const retry = /^retry\s+(\S+)$/.exec(args?.trim() ?? '');
    if (retry) {
      const task = videos.find((item) => item.taskId === retry[1]);
      try {
        if (
          !task?.canRetry ||
          !manager ||
          !(await manager.retryDownload(task.taskId))
        ) {
          return {
            type: 'message',
            messageType: 'error',
            content: t('No failed video download to retry.'),
          };
        }
        return {
          type: 'message',
          messageType: 'info',
          content: t('Video download retry started.'),
        };
      } catch {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Could not retry the video download.'),
        };
      }
    }
    // Each registry already tags entries with `kind`, so no per-entry
    // mapping is needed here — just spread into a single sorted list.
    const agentEntries: AgentTask[] = [
      ...config.getBackgroundTaskRegistry().getAll(),
    ];
    const shellEntries: ShellTask[] = [
      ...config.getBackgroundShellRegistry().getAll(),
    ];
    const monitorEntries: MonitorTask[] = [
      ...config.getMonitorRegistry().getAll(),
    ];
    const entries: TaskEntry[] = [
      ...agentEntries,
      ...shellEntries,
      ...monitorEntries,
    ].sort((a, b) => a.startTime - b.startTime);

    if (entries.length === 0 && !videos.length) {
      return {
        type: 'message' as const,
        messageType: 'info' as const,
        content: t('No background tasks.'),
      };
    }

    const now = Date.now();
    const lines: string[] = [];
    // Soft redirect: in interactive mode the dialog is richer (per-entry
    // detail view, live updates, cancel keybinding). Don't show the hint
    // in non_interactive / acp — those consumers have no dialog to point
    // at and the noise just clutters their output. The wording avoids
    // pinning a single-key path because Down may pass through the Arena
    // agent tab bar first when subagents are present (`InputPrompt`
    // focus chain: agent tab bar → bg pill); calling it "the footer
    // Background tasks pill" lets the user reach it however the focus
    // chain routes them today.
    if (context.executionMode === 'interactive') {
      lines.push(
        t(
          'Tip: focus the Background tasks pill in the footer (use ↓ from an empty composer) and press Enter for the interactive dialog with detail view + live updates.',
        ),
        '',
      );
    }
    lines.push(
      t('Background tasks ({{count}} total)', {
        count: String(entries.length + videos.length),
      }),
      '',
    );
    for (const entry of entries) {
      const endTime = entry.endTime ?? now;
      const runtime = formatDuration(endTime - entry.startTime, {
        hideTrailingZeros: true,
      });
      const pidPart =
        (entry.kind === 'shell' || entry.kind === 'monitor') &&
        entry.pid !== undefined
          ? ` pid=${entry.pid}`
          : '';
      lines.push(
        `[${taskId(entry)}] ${statusLabel(entry)}  ${runtime}${pidPart}  ${taskLabel(entry)}`,
      );
      const outputPath = taskOutputPath(entry);
      if (outputPath) {
        lines.push(`            output: ${outputPath}`);
      }
    }

    for (const task of videos) {
      const elapsed = task.active
        ? '  ' +
          formatDuration(now - task.createdAt, { hideTrailingZeros: true })
        : '';
      lines.push(
        `[${task.taskId}] ${t(task.phase)}${elapsed}  ${t('video')} (${videoOperationLabel(task.operation)})`,
      );
      if (task.error) lines.push('  ' + videoDiagnostic(task.error));
      for (const output of task.outputs)
        lines.push(
          `  ${videoOutputLabel(output.role)}: ${output.workspacePath ?? t(output.state)}`,
        );
      if (task.canRetry) lines.push(`  /tasks retry ${task.taskId}`);
    }

    // Defense in depth: registry entries carry user-supplied / process-
    // supplied strings (description, command, error from spawn / settle).
    // A maliciously-crafted value could otherwise reach the terminal
    // verbatim and corrupt display via:
    //   - ANSI escape sequences (CSI / OSC / SGR — start with ESC)
    //   - bare C0 control bytes (BEL 0x07 audible bell, BS 0x08 cursor
    //     back, VT 0x0B, FF 0x0C, …)
    //   - C1 control bytes (0x80–0x9F)
    //   - VT control sequences
    // `stripUnsafeCharacters` (textUtils.ts) handles all four classes in
    // one pass while preserving TAB / CR / LF that we genuinely need
    // for line breaks and tabular formatting. Wrapping the joined
    // output once covers every field — including any future kind's
    // fields — without per-site sanitization sprawl.
    return {
      type: 'message' as const,
      messageType: 'info' as const,
      content: stripUnsafeCharacters(lines.join('\n')),
    };
  },
};
