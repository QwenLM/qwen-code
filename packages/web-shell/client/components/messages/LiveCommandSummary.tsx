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

export function LiveCommandSummary({ tools }: { tools: ACPToolCall[] }) {
  const { t } = useI18n();
  const now = useSharedNow(
    tools.some((tool) => Number.isFinite(tool.startTime)),
  );
  return (
    <>
      {tools.map((tool) => {
        const { core, seconds } = describeCommand(tool);
        const description = getShellToolSemanticDescription(tool);
        const formattedDescription = description
          ? sanitizeControlChars(truncateText(description, 120))
          : undefined;
        const inlineCommand = !formattedDescription && seconds === undefined;
        const showSecondaryRow =
          seconds !== undefined ||
          (formattedDescription !== undefined && core !== 'Shell');
        const start = tool.startTime;
        const elapsed =
          start && Number.isFinite(start)
            ? Math.max(0, (now - start) / 1000)
            : undefined;
        return (
          <span className={styles.row} key={tool.callId}>
            <span className={styles.label}>
              {t(
                seconds === undefined
                  ? 'runningCommands.live.running'
                  : 'runningCommands.live.waiting',
              )}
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
                {clock(Math.floor(elapsed))}
              </time>
            )}
            {showSecondaryRow && (
              <code className={styles.command}>
                <MachineText>{core}</MachineText>
              </code>
            )}
            {elapsed !== undefined && seconds !== undefined && (
              <span>
                {t('runningCommands.live.remaining', {
                  time: clock(Math.max(0, Math.ceil(seconds - elapsed))),
                })}
              </span>
            )}
          </span>
        );
      })}
    </>
  );
}
