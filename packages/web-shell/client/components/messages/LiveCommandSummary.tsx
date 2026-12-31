import type { ACPToolCall } from '../../adapters/types';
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
    ? active.map((tool) => ({ tool, ...describeCommand(tool) }))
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

export function LiveCommandSummary({
  commands,
  workspaceCwd,
}: {
  commands: NonNullable<ReturnType<typeof liveCommands>>;
  workspaceCwd?: string;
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
            : getWaitReason(tool, workspaceCwd);
        const formattedDescription = description
          ? sanitizeControlChars(truncateText(description, 120))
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
                <span className={styles.track} aria-hidden="true">
                  <span
                    style={{
                      width: `${seconds ? Math.min(1, elapsed / seconds) * 100 : 100}%`,
                    }}
                  />
                </span>
                <span>
                  {t('runningCommands.live.remaining', {
                    time: clock(Math.max(0, Math.ceil(seconds - elapsed))),
                  })}
                </span>
              </>
            )}
          </span>
        );
      })}
    </>
  );
}
