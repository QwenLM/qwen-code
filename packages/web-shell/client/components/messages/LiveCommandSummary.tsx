import { useMemo } from 'react';
import type { ACPToolCall } from '../../adapters/types';
import { isBackgroundSubAgentToolCall } from '../../adapters/toolClassification';
import { useSharedNow } from '../../hooks/useSharedNow';
import { useI18n } from '../../i18n';
import { MachineText } from '../ui/machine-text';
import {
  getShellToolSemanticDescription,
  isActiveToolStatus,
  isShellToolName,
  sanitizeControlChars,
  truncateText,
} from './toolFormatting';
import styles from './LiveCommandSummary.module.css';

const MAX_VISIBLE_COMMANDS = 3;
const MAX_DESCRIPTION_CHARS = 120;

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
    ? active
    : undefined;
}

function describeCommand(tool: ACPToolCall) {
  const command =
    typeof tool.args?.command === 'string' ? tool.args.command : '';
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
  const prefix = command
    .slice(0, 256)
    .replace(/^[ \t]*(?:[A-Za-z_]\w*=[\w./:-]+[ \t]+)*/, '');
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
    return { core: `git ${action}` };
  }
  return { core: /^[a-zA-Z][\w.-]{0,31}$/.test(program) ? program : 'Shell' };
}

function clock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * Collapsed live header for foreground shell commands. Renders only derived,
 * non-content facts: state, semantic description, a whitelisted command core,
 * and a countdown or elapsed clock. Command output is deliberately never
 * rendered here — the transport's `rawOutput` is untrusted terminal text whose
 * credentials cannot be enumerated, and its `totalLines` counts viewport rows
 * rather than cumulative output. Output stays in the expanded card.
 */
export function LiveCommandSummary({ tools }: { tools: ACPToolCall[] }) {
  const { t } = useI18n();
  const now = useSharedNow(
    tools.some((tool) => Number.isFinite(tool.startTime)),
  );
  const visibleTools = useMemo(
    () => tools.slice(0, MAX_VISIBLE_COMMANDS),
    [tools],
  );
  const hiddenCount = tools.length - visibleTools.length;
  return (
    <>
      {visibleTools.map((tool) => {
        const { core, seconds } = describeCommand(tool);
        const description = getShellToolSemanticDescription(tool);
        const formattedDescription = description
          ? sanitizeControlChars(
              truncateText(description, MAX_DESCRIPTION_CHARS),
            )
          : undefined;
        const showCommand =
          seconds !== undefined ||
          formattedDescription === undefined ||
          core !== 'Shell';
        const start = tool.startTime;
        const elapsed =
          start && Number.isFinite(start)
            ? Math.max(0, (now - start) / 1000)
            : undefined;
        const waiting = seconds !== undefined;
        const remainingSeconds =
          waiting && elapsed !== undefined && seconds !== undefined
            ? Math.max(0, Math.ceil(seconds - elapsed))
            : undefined;
        const elapsedSeconds =
          !waiting && elapsed !== undefined ? Math.floor(elapsed) : undefined;
        return (
          <span className={styles.row} key={tool.callId}>
            <span className={styles.label}>
              <span className={styles.state}>
                {t(
                  waiting
                    ? 'runningCommands.live.waiting'
                    : 'runningCommands.live.running',
                )}
              </span>
              {formattedDescription && (
                <>
                  <span className={styles.separator} aria-hidden="true">
                    ·
                  </span>
                  <bdi className={styles.description}>
                    {formattedDescription}
                  </bdi>
                </>
              )}
              {showCommand && (
                <>
                  <span className={styles.separator} aria-hidden="true">
                    ·
                  </span>
                  <code className={styles.command}>
                    <MachineText>{core}</MachineText>
                  </code>
                </>
              )}
            </span>
            {remainingSeconds !== undefined && (
              <span className={styles.metricCell}>
                <span className={styles.separator} aria-hidden="true">
                  ·
                </span>
                <span className={styles.metric}>
                  {t('runningCommands.live.remaining', {
                    time: clock(remainingSeconds),
                  })}
                </span>
              </span>
            )}
            {elapsedSeconds !== undefined && (
              <span className={styles.metricCell}>
                <span className={styles.separator} aria-hidden="true">
                  ·
                </span>
                <time
                  className={styles.metric}
                  dir="ltr"
                  dateTime={`PT${elapsedSeconds}S`}
                >
                  {clock(elapsedSeconds)}
                </time>
              </span>
            )}
          </span>
        );
      })}
      {hiddenCount > 0 && (
        <span className={styles.more}>
          {t('runningCommands.live.more', { count: hiddenCount })}
        </span>
      )}
    </>
  );
}
