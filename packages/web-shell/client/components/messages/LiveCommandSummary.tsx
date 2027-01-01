import { useEffect, useMemo, useRef, useState } from 'react';
import {
  buildTailBytes,
  isWorkspaceBuild,
  workspaceBuildProgress,
} from './workspace-build-progress';
import { testRunProgress } from './test-run-progress';
import type { ACPToolCall } from '../../adapters/types';
import { useShellDetails } from '../../shellDetailsContext';
import { isBackgroundSubAgentToolCall } from '../../adapters/toolClassification';
import { useSharedNow } from '../../hooks/useSharedNow';
import { useI18n } from '../../i18n';
import { MachineText } from '../ui/machine-text';
import {
  getShellToolSemanticDescription,
  getWaitReason,
  isActiveToolStatus,
  isShellToolName,
  sanitizeControlChars,
  truncateText,
} from './toolFormatting';
import { formatLiveElapsed } from './tools/toolDisplay';
import styles from './LiveCommandSummary.module.css';

export function liveCommands(tools: ACPToolCall[]) {
  const active = tools.filter(
    (tool) =>
      isActiveToolStatus(tool.status) && !isBackgroundSubAgentToolCall(tool),
  );
  return active.length &&
    active.every(
      (tool) =>
        isShellToolName(tool.toolName) &&
        tool.status !== 'pending' &&
        !tool.wasCancelled &&
        tool.endTime == null &&
        tool.executionMode !== 'background' &&
        !tool.args?.is_background &&
        !tool.args?.run_in_background,
    )
    ? active.map((tool) => ({ tool, ...describeCommand(tool.args?.command) }))
    : undefined;
}

function describeCommand(command: unknown) {
  if (typeof command !== 'string') return { core: 'Shell' };
  const sleep =
    /^[ \t]*sleep[ \t]+(\d+(?:\.\d+)?|\.\d+)([smhd]?)(?:[ \t]+(?:#[^\r\n]*)?)?(?:[ \t]*\r?\n)?$/.exec(
      command,
    );
  if (sleep) {
    const [, value, unit] = sleep;
    const seconds =
      Number(value) *
      (unit === 'd' ? 86400 : unit === 'h' ? 3600 : unit === 'm' ? 60 : 1);
    if (Number.isSafeInteger(Math.ceil(seconds)) && value.length <= 16) {
      return { core: `sleep ${value}${unit}`, seconds };
    }
  }
  // Never echo arbitrary arguments, inline scripts, assignments or URL credentials.
  const head = command.slice(0, 256).replace(/^[ \t]+/, '');
  const raw =
    command.length > 256 && /[^ \t;&|\r\n]/.test(command.charAt(256))
      ? head.replace(/[^ \t;&|\r\n]+$/, '')
      : head;
  const afterCd = raw.replace(/^cd[ \t]+[\w./-]+[ \t]*&&[ \t]*/, '');
  const afterEnv = afterCd.replace(/^(?:[A-Za-z_]\w*=[\w./:-]+[ \t]+)+/, '');
  const prefix = afterEnv
    .replace(/^timeout[ \t]+\d+[smhd]?[ \t]+/, '')
    .replace(/^corepack[ \t]+(?=(?:pnpm|yarn)[ \t])/, '')
    .replace(/^npx[ \t]+(?=(?:vitest|tsc)(?:[ \t]|$))/, '');
  const strippedWrapper = afterCd !== raw || prefix !== afterEnv;
  const [program, action, script] = prefix
    .split(/[;&|\r\n]/, 1)[0]
    .split(/[ \t]+/, 3);
  if (/^(npm|pnpm|yarn)$/.test(program)) {
    const task = action === 'run' ? script : action;
    if (/^(build|test|lint|typecheck|bundle|dev|start|install)$/.test(task)) {
      return { core: `${program} ${action === 'run' ? 'run ' : ''}${task}` };
    }
  }
  if (
    program === 'git' &&
    /^(status|diff|log|show|fetch|pull|push|commit)$/.test(action)
  ) {
    const pair =
      command.length <= 256 &&
      /^git[ \t]+(?:status|diff|log|show|fetch|pull|push|commit)(?:[ \t]+[\w./-]+)*[ \t]*&&[ \t]*git[ \t]+(?:status|diff|log|show|fetch|pull|push|commit)(?:[ \t]+[\w./-]+)*[ \t]*$/.test(
        prefix,
      );
    return { core: `git ${action}${pair ? ' +1' : ''}` };
  }
  if (
    program === 'gh' &&
    action === 'pr' &&
    /^(checks|view|list)$/.test(script)
  ) {
    return { core: `gh pr ${script}` };
  }
  if (program === 'vitest' && action === 'run') return { core: 'vitest run' };
  if (program === 'mvn' && action === 'test') return { core: 'mvn test' };
  if (
    /^(cd|timeout|corepack|npx)$/.test(program) ||
    (strippedWrapper &&
      !/^(tsc|vitest|node|python3|mvn|git|gh|npm|pnpm|yarn)$/.test(program))
  ) {
    return { core: 'Shell' };
  }
  return { core: /^[a-zA-Z][\w.-]{0,31}$/.test(program) ? program : 'Shell' };
}

function clock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function WaitTrack({ fraction }: { fraction: number }) {
  return (
    <span className={styles.track} aria-hidden="true">
      <span style={{ width: `${fraction * 100}%` }} />
    </span>
  );
}

function WaitActivity({
  reason,
  now,
  fraction,
  enabled,
}: {
  reason?: string;
  now: number;
  fraction: number;
  enabled: boolean;
}) {
  const { t } = useI18n();
  const context = useShellDetails();
  const details = enabled ? context : undefined;
  const {
    sessionId,
    getTaskRuntime,
    runningShells = [],
    snapshotAt,
  } = details ?? {};
  const matched = reason?.match(/\bbg_[0-9a-f]{8}\b/g);
  const ids = matched ? [...new Set(matched)] : undefined;
  const task = ids
    ? ids.length === 1
      ? details?.getTask(ids[0])
      : undefined
    : runningShells.length === 1
      ? runningShells[0]
      : undefined;
  const running =
    task && task.isBackgrounded !== false && task.status === 'running'
      ? task
      : undefined;
  const { id, startTime, command } = running ?? {};
  const source = useMemo(
    () => ({
      sessionId,
      id,
      startTime,
      parse:
        command && isWorkspaceBuild(command)
          ? workspaceBuildProgress()
          : testRunProgress(command ?? ''),
    }),
    [command, id, startTime, sessionId],
  );
  const targetKey = `${sessionId ?? ''}:${id ?? ''}:${startTime ?? ''}:${command ?? ''}`;
  const lastTargetRef = useRef(targetKey);
  const epochRef = useRef(0);
  if (lastTargetRef.current !== targetKey) {
    lastTargetRef.current = targetKey;
    epochRef.current += 1;
  }
  const [sample, setSample] = useState<{
    at: number;
    source: typeof source;
    progress?: {
      done: number;
      total: number;
      failed?: number;
      current?: boolean;
    };
    epoch: number;
  }>();
  const requestRef = useRef(0);
  const settledRef = useRef(0);
  const mountedRef = useRef(false);
  const [visible, setVisible] = useState(() => !document.hidden);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const update = () => {
      const hidden = document.hidden;
      setVisible(!hidden);
      if (hidden) {
        epochRef.current += 1;
        setSample(undefined);
      }
    };
    document.addEventListener('visibilitychange', update);
    update();
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  useEffect(() => {
    setSample(undefined);
  }, [targetKey]);

  useEffect(() => {
    if (!running || !sessionId || !getTaskRuntime || !visible) return;
    const taskId = running.id;
    const epoch = epochRef.current;
    const requestedAt = Date.now();
    const requestId = ++requestRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      !document.hidden &&
      epochRef.current === epoch &&
      lastTargetRef.current === targetKey;
    void getTaskRuntime(taskId, {
      tailBytes: source.parse ? buildTailBytes : 1,
    })
      .then((result) => {
        if (!isCurrent() || requestId < settledRef.current) return;
        settledRef.current = requestId;
        const { runtime } = result;
        if (
          result.sessionId !== sessionId ||
          result.taskId !== taskId ||
          !runtime?.outputBytes ||
          runtime.outputAgeMs === undefined
        ) {
          setSample(undefined);
          return;
        }
        const at = requestedAt - runtime.outputAgeMs;
        const progress = source.parse?.(runtime);
        setSample({ source, progress, at, epoch });
      })
      .catch(() => {
        if (!isCurrent() || requestId < settledRef.current) return;
        settledRef.current = requestId;
        setSample(undefined);
      });
  }, [
    getTaskRuntime,
    running,
    sessionId,
    snapshotAt,
    source,
    targetKey,
    visible,
  ]);

  const timer = <WaitTrack fraction={fraction} />;

  // Session polling pauses while the tasks panel owns refreshes.
  if (
    (!task || running) &&
    details?.snapshotAt !== undefined &&
    now - details.snapshotAt > 10000
  )
    return timer;
  const background = t('runningCommands.live.background');
  const current =
    sample && sample.epoch === epochRef.current && sample.source === source
      ? sample
      : undefined;
  const progress = current?.progress;
  const count = progress && (
    <>
      {t(
        progress.current
          ? 'runningCommands.live.currentTest'
          : progress.failed !== undefined
            ? 'runningCommands.live.tests'
            : 'runningCommands.live.packages',
      )}{' '}
      <bdi dir="ltr">
        {progress.done}/{progress.total}
      </bdi>
      {!!progress.failed &&
        ` · ${t('runningCommands.live.failed', { count: progress.failed })}`}
    </>
  );
  return (
    <>
      {ids && progress && !progress.current ? (
        <WaitTrack fraction={progress.done / progress.total} />
      ) : (
        timer
      )}
      {task && task.isBackgrounded !== false ? (
        <span className={styles.activity}>
          {!ids && `${background} · `}
          <MachineText>{describeCommand(task.command).core}</MachineText>
          {' · '}
          {count ?? t(`tasks.${task.status}`)}
          {current &&
            ` · ${t('runningCommands.live.outputAge', { time: formatLiveElapsed(now - current.at) })}`}
        </span>
      ) : (
        !ids &&
        runningShells.length > 1 && (
          <span className={styles.activity}>
            {background} · {t('tasks.running')} × {runningShells.length}
          </span>
        )
      )}
    </>
  );
}

export function LiveCommandSummary({
  commands,
}: {
  commands: NonNullable<ReturnType<typeof liveCommands>>;
}) {
  const { t } = useI18n();
  const now = useSharedNow(
    commands.some(({ tool }) => Number.isFinite(tool.startTime)),
  );
  return (
    <>
      {commands.map(({ tool, core, seconds }) => {
        const description =
          seconds === undefined
            ? getShellToolSemanticDescription(tool)
            : getWaitReason(tool);
        const truncatedDescription = description
          ? truncateText(description, 120)
          : undefined;
        const formattedDescription = truncatedDescription
          ? sanitizeControlChars(truncatedDescription)
          : undefined;
        const inlineCommand = !formattedDescription && seconds === undefined;
        const showSecondaryRow =
          seconds === undefined &&
          formattedDescription !== undefined &&
          core !== 'Shell';
        const start = tool.startTime;
        const elapsed =
          start && Number.isFinite(start)
            ? Math.max(0, (now - start) / 1000)
            : undefined;
        return (
          <span
            className={styles.row}
            key={tool.callId}
            data-waiting={seconds !== undefined || undefined}
            data-has-command={showSecondaryRow || undefined}
          >
            <span className={styles.label}>
              <span
                className={
                  seconds === undefined || formattedDescription
                    ? 'sr-only'
                    : undefined
                }
              >
                {seconds === undefined
                  ? t('runningCommands.live.running')
                  : t('runningCommands.live.waiting')}
              </span>
              {formattedDescription && (
                <bdi className={styles.description}>{formattedDescription}</bdi>
              )}
              {inlineCommand && (
                <code className={styles.inlineCommand}>
                  <MachineText>{core}</MachineText>
                </code>
              )}
            </span>
            {elapsed !== undefined && (
              <time dir="ltr" dateTime={`PT${Math.floor(elapsed)}S`}>
                {elapsed < 1
                  ? '0s'
                  : formatLiveElapsed(Math.floor(elapsed) * 1000)}
              </time>
            )}
            {showSecondaryRow && (
              <code className={styles.command}>
                <MachineText>{core}</MachineText>
              </code>
            )}
            {elapsed !== undefined && seconds !== undefined && (
              <>
                <span>
                  {t('runningCommands.live.remaining', {
                    time: clock(Math.max(0, Math.ceil(seconds - elapsed))),
                  })}
                </span>
                <WaitActivity
                  reason={description}
                  enabled={
                    commands.length === 1 &&
                    truncatedDescription === description
                  }
                  now={now}
                  fraction={seconds ? Math.min(1, elapsed / seconds) : 1}
                />
              </>
            )}
          </span>
        );
      })}
    </>
  );
}
