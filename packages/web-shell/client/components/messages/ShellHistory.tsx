import { useEffect, useState, type ReactNode } from 'react';
import type { ACPToolCall, ToolGroupMessage } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { useToolRevealFollowPause } from '../../toolRevealContext';
import { isShellResultDisplay } from '../../utils/shell-result-display';
import { isShellToolName } from './toolFormatting';
import styles from './ShellHistory.module.css';

function outcome(tool: ACPToolCall) {
  const result = isShellResultDisplay(tool.rawOutput)
    ? tool.rawOutput
    : undefined;
  if (tool.wasCancelled || result?.outcome === 'cancelled') return 'cancelled';
  if (
    tool.status === 'failed' ||
    result?.outcome === 'failed' ||
    result?.outcome === 'timed_out' ||
    result?.error ||
    result?.signal ||
    (result?.exitCode != null && result.exitCode !== 0)
  )
    return 'failed';
  if (
    tool.status !== 'completed' ||
    result?.exitCode !== 0 ||
    tool.executionMode === 'background' ||
    tool.backgroundResultPending ||
    tool.args?.is_background ||
    tool.args?.run_in_background
  )
    return 'unknown';
  return 'succeeded';
}

const waitCommand = /^sleep[ \t]+\d+(?:\.\d+)?[smhd]?$/;
const probeCommand =
  /^(?:tail(?: -n \d+)? (?!-)[\w./-]+|git status(?: --short| --porcelain)?|ps -p \d+(?: -o [\w,=]+)?|gh (?:pr checks|run view) \d+(?: --json [\w,]+)?)$/;

function poll(tool: ACPToolCall) {
  const args = tool.args;
  if (
    !args ||
    typeof args.command !== 'string' ||
    !isShellResultDisplay(tool.rawOutput) ||
    tool.subTools ||
    tool.subContent ||
    tool.toolResult
  )
    return;
  if (
    Object.keys(args).some(
      (key) =>
        ![
          'command',
          'description',
          'directory',
          'cwd',
          'timeout',
          'is_background',
          'run_in_background',
        ].includes(key),
    )
  )
    return;
  const command = args.command.trim();
  const wait = waitCommand.test(command);
  if (!wait && !probeCommand.test(command)) return;
  return {
    probe: wait ? undefined : command,
    context: JSON.stringify([
      tool.toolName,
      tool.parentToolCallId,
      tool.agentPath,
      args.directory,
      args.cwd,
      tool.rawOutput.directory,
    ]),
  };
}

interface Run {
  start: number;
  context: string;
  probe?: string;
  waits: number;
  checks: number;
}

export function projectShellHistory(
  tools: ACPToolCall[],
  thoughts?: ToolGroupMessage['thoughts'],
  revealId?: string,
) {
  const counts = { succeeded: 0, failed: 0, cancelled: 0, unknown: 0 };
  let firstFailure: string | undefined;
  const breaks = new Set(thoughts?.map((thought) => thought.beforeToolCallId));
  const runs = new Map<number, Run>();
  const waits = new Map<number, Run>();
  let run: Run | undefined;
  tools.forEach((tool, index) => {
    if (!isShellToolName(tool.toolName)) {
      run = undefined;
      return;
    }
    const state = outcome(tool);
    counts[state]++;
    if (state === 'failed') firstFailure ??= tool.callId;
    const candidate = state === 'succeeded' && poll(tool);
    if (!candidate || breaks.has(tool.callId)) {
      run = undefined;
      return;
    }
    if (
      !run ||
      run.context !== candidate.context ||
      (run.probe && candidate.probe && run.probe !== candidate.probe)
    ) {
      run = { start: index, context: candidate.context, waits: 0, checks: 0 };
    }
    run.probe ??= candidate.probe;
    if (candidate.probe) run.checks++;
    else {
      run.waits++;
      const consecutive = (index > run.start && waits.get(index - 1)) || {
        ...run,
        start: index,
        waits: 0,
        checks: 0,
      };
      consecutive.waits++;
      waits.set(index, consecutive);
    }
    runs.set(index, run);
  });
  function renderRows(render: (tool: ACPToolCall) => ReactNode[]) {
    return tools.flatMap<ReactNode>((tool, index) => {
      const sequence = runs.get(index);
      const run = sequence?.checks === 1 ? waits.get(index) : sequence;
      if (!run || (run.waits < 2 && run.checks < 2)) return render(tool);
      if (run.start !== index) return [];
      const members = tools.slice(index, index + run.waits + run.checks);
      return [
        <PollRun
          key={`poll:${tool.callId}`}
          run={run}
          revealed={members.some((member) => member.callId === revealId)}
        >
          {members.flatMap(render)}
        </PollRun>,
      ];
    });
  }
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  return { counts, firstFailure, renderRows, mixed: total !== tools.length };
}

type History = ReturnType<typeof projectShellHistory>;

export const shellHistoryCompactContainerClass = styles.compactContainer;

export function hasCompactShellHistory(
  history: History | undefined,
  expanded: boolean,
): boolean {
  if (!history || expanded) return false;
  const { counts } = history;
  const total =
    counts.succeeded + counts.failed + counts.cancelled + counts.unknown;
  return total >= 2 && counts.failed > 0;
}

export function ShellHistory({
  history,
  expanded,
  reveal,
}: {
  history: History;
  expanded: boolean;
  reveal: (id: string) => void;
}) {
  const { t } = useI18n();
  const pauseFollow = useToolRevealFollowPause();
  const { counts, firstFailure } = history;
  const total =
    counts.succeeded + counts.failed + counts.cancelled + counts.unknown;
  if (total < 2 || (!expanded && !counts.failed)) return null;
  const failed = t('runningCommands.history.failed', { count: counts.failed });
  return (
    <div className={expanded ? styles.summary : styles.compact}>
      {expanded && history.mixed && <span>{t('tasks.kind.shell')}</span>}
      {expanded && counts.succeeded > 0 && (
        <span>
          {t('runningCommands.history.succeeded', { count: counts.succeeded })}
        </span>
      )}
      {firstFailure !== undefined && (
        <button
          type="button"
          className={styles.failure}
          aria-label={`${failed} · ${t('runningCommands.history.first')}`}
          onClick={(event) => {
            const group = event.currentTarget.parentElement?.parentElement;
            pauseFollow?.();
            reveal(firstFailure);
            requestAnimationFrame(() => {
              const target = Array.from(
                group?.querySelectorAll<HTMLElement>(
                  '[data-transcript-tool-call-id]',
                ) ?? [],
              ).find(
                (row) => row.dataset.transcriptToolCallId === firstFailure,
              );
              target
                ?.querySelector<HTMLElement>('[role="button"]')
                ?.focus({ preventScroll: true });
              target?.scrollIntoView({ block: 'center' });
            });
          }}
        >
          {failed}
        </button>
      )}
      {expanded && counts.cancelled > 0 && (
        <span>
          {t('runningCommands.history.cancelled', { count: counts.cancelled })}
        </span>
      )}
      {expanded && counts.unknown > 0 && (
        <span>
          {t('runningCommands.history.unknown', { count: counts.unknown })}
        </span>
      )}
    </div>
  );
}

function PollRun({
  run,
  children,
  revealed,
}: {
  run: Run;
  children: ReactNode;
  revealed: boolean;
}) {
  const [open, setOpen] = useState(revealed);
  useEffect(() => {
    if (revealed) setOpen(true);
  }, [revealed]);
  const { t } = useI18n();
  return (
    <>
      <button
        type="button"
        className={styles.poll}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span aria-hidden="true">{open ? '▾' : '▸'}</span>
        {t('runningCommands.history.poll', {
          waits: run.waits,
          checks: run.checks,
        })}
      </button>
      {open && children}
    </>
  );
}
