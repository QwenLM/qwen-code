import { useMemo } from 'react';
import type { ACPToolCall } from '../../adapters/types';
import { isBackgroundSubAgentToolCall } from '../../adapters/toolClassification';
import { useSharedNow } from '../../hooks/useSharedNow';
import { useI18n } from '../../i18n';
import { MachineText } from '../ui/machine-text';
import {
  capEscapedText,
  getShellToolSemanticDescription,
  isActiveToolStatus,
  isShellToolName,
  sanitizeControlChars,
  truncateText,
} from './toolFormatting';
import { summarizeShellLiveOutput } from './tools/shellLiveOutput';
import styles from './LiveCommandSummary.module.css';

const MAX_VISIBLE_COMMANDS = 3;
const MAX_DESCRIPTION_CHARS = 120;
const MAX_TAIL_CHARS = 80;

// A credential identifier must contain a core credential word AND end on a
// credential word, so `secret_key`/`sessionToken` mask while `token_count`,
// `secret_name` and `secretKeyName` stay intact. Bare `key`/`hash` may only
// terminate a name, never qualify one on their own (`sort_key` stays intact).
const CRED_CORE =
  'token|secret|password|passwd|passphrase|credential|api[-_]?key|apikey|private[-_]?key|access[-_]?key|signing[-_]?key';
const CRED_END = `${CRED_CORE}|key|hash`;
const CRED_CORE_CAMEL = 'Token|Secret|Password|Passphrase|Credential';
const CRED_END_CAMEL = `${CRED_CORE_CAMEL}|Key|Hash`;
// A camelCase name qualifies either by a capitalized core word anywhere, or by
// a lowercase core word at the start followed by a case transition. The
// transition itself may be camelCase (`sessionToken`) or PascalCase
// (`AccessToken`); a single capitalized word is left to the segment rule.
// Authorization keys are excluded here because their values run to end of line
// and are handled by the dedicated rules below.
const CAMEL_CORE_LOOKAHEAD = `(?:[\\w-]*(?:${CRED_CORE_CAMEL})|(?:token|secret|password|passwd|passphrase|credential)[a-z0-9]*[A-Z])`;
const CAMEL_TRANSITION = '(?:[a-z0-9]+[A-Z]|[A-Z][a-z0-9]+[A-Z])';
const REDACT_VALUE =
  '("(?:[^"\\\\]|\\\\.)*(?:"|$)|\'(?:[^\'\\\\]|\\\\.)*(?:\'|$)|[^\\s,;]+)';
const REDACT_FLAG_VALUE =
  '("(?:[^"\\\\]|\\\\.)*(?:"|$)|\'(?:[^\'\\\\]|\\\\.)*(?:\'|$)|[^\\s,;"]+)';

const SEGMENT_KV = new RegExp(
  `(?<![\\w-])(?=(?:[\\w-]*[_-])?(?:${CRED_CORE})(?:[_-][\\w-]*)?(?![\\w-]))(?=(?:[\\w-]*[_-])?(?:${CRED_END})(?![\\w-]))([\\w-]+)(?![\\w-])(["']?\\s*[=:]\\s*)${REDACT_VALUE}`,
  'gi',
);
const SEGMENT_FLAG = new RegExp(
  `(^|[\\s"'=(,:;|&])(?=--?(?:[\\w-]*[_-])?(?:${CRED_CORE}|authorization)(?:[_-][\\w-]*)?(?![\\w-]))(?=--?(?:[\\w-]*[_-])?(?:${CRED_END}|authorization)(?![\\w-]))(--?[\\w-]+)(?![\\w-])([ \\t]+)${REDACT_FLAG_VALUE}`,
  'gi',
);
const CAMEL_KV = new RegExp(
  `(?<![\\w-])(?=${CAMEL_TRANSITION})(?=${CAMEL_CORE_LOOKAHEAD})(?=[\\w-]*(?:${CRED_END_CAMEL})(?![\\w-]))([\\w-]+)(?![\\w-])(["']?\\s*[=:]\\s*)${REDACT_VALUE}`,
  'g',
);
const CAMEL_FLAG = new RegExp(
  `(^|[\\s"'=(,:;|&])(?=--?${CAMEL_TRANSITION})(?=--?${CAMEL_CORE_LOOKAHEAD})(?=--?[\\w-]*(?:${CRED_END_CAMEL})(?![\\w-]))(--?[\\w-]+)(?![\\w-])([ \\t]+)${REDACT_FLAG_VALUE}`,
  'g',
);
// Authorization values run to end of line, so a prefixed camelCase/PascalCase
// Authorization key needs its own whole-value rule. A bare `Authorization` or
// `*_AUTHORIZATION` key is already handled by the rule above, so requiring a
// non-empty prefix word here keeps the two from masking each other's output.
const CAMEL_AUTHORIZATION =
  /(?<![\w-])(?=(?:[a-z0-9]+|[A-Z][a-z0-9]+)Authorization)([\w-]+)(?![\w-])(["']?\s*[:=]\s*["']?(?:[A-Za-z][\w-]*\s+)?)[^"\r\n]+/g;

function redactLiveTail(line: string) {
  return line
    .replace(
      /(?<![\w-])(?=[\w-]*authorization)(?=(?:[\w-]*[_-])?(?:authorization|token|secret|password|passwd|passphrase|credential|key|hash)(?![\w-]))([\w-]+)(?![\w-])(["']?\s*[:=]\s*["']?(?:[a-z][\w-]*\s+)?)[^"\r\n]+/gi,
      '$1$2…',
    )
    .replace(CAMEL_AUTHORIZATION, '$1$2…')
    .replace(/\b((?:set-)?cookie\s*[:=]\s*)[^"\r\n]+/gi, '$1…')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer …')
    .replace(
      /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^/\s:?#]*):[^/\s?#]+@/gi,
      '$1:…@',
    )
    .replace(SEGMENT_FLAG, '$1$2$3…')
    .replace(CAMEL_FLAG, '$1$2$3…')
    .replace(
      /(^|[\s"'=(])(-u[ \t]*|--user(?:[ \t]+|=))(?!\d+(?::\d+)+(?:[\s,;]|$))("(?:[^"\\:]|\\.)*:(?:[^"\\]|\\.)*(?:"|$)|'(?:[^'\\:]|\\.)*:(?:[^'\\]|\\.)*(?:'|$)|[^\s:]*:[^\s,;"]+|[^\s:]+:)/gi,
      '$1$2…',
    )
    .replace(SEGMENT_KV, '$1$2…')
    .replace(CAMEL_KV, '$1$2…')
    .replace(
      /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g,
      '…',
    )
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|npm_[A-Za-z0-9]{36}|sk-[A-Za-z0-9_-]{16,})(?![A-Za-z0-9_-])/g,
      '…',
    );
}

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
  const visibleTools = useMemo(
    () => tools.slice(0, MAX_VISIBLE_COMMANDS),
    [tools],
  );
  const hiddenCount = tools.length - visibleTools.length;
  const progress = useMemo(() => {
    const byCallId = new Map<string, { lines?: number; tail?: string }>();
    for (const tool of visibleTools) {
      const summary = summarizeShellLiveOutput(tool.rawOutput);
      if (!summary) continue;
      const tail = summary.tailLine
        ? capEscapedText(redactLiveTail(summary.tailLine), MAX_TAIL_CHARS)
        : undefined;
      byCallId.set(tool.callId, { lines: summary.totalLines, tail });
    }
    return byCallId;
  }, [visibleTools]);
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
        const live = waiting ? undefined : progress.get(tool.callId);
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
              <>
                <span className={styles.separator} aria-hidden="true">
                  ·
                </span>
                <span className={styles.metric}>
                  {t('runningCommands.live.remaining', {
                    time: clock(remainingSeconds),
                  })}
                </span>
              </>
            )}
            {elapsedSeconds !== undefined && (
              <>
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
              </>
            )}
            {live?.lines !== undefined && (
              <>
                <span className={styles.separator} aria-hidden="true">
                  ·
                </span>
                <span className={styles.metric}>
                  {t('runningCommands.live.lines', { count: live.lines })}
                </span>
              </>
            )}
            {live?.tail && (
              <>
                <span className={styles.separator} aria-hidden="true">
                  ·
                </span>
                <bdi dir="ltr" className={styles.tail}>
                  {live.tail}
                </bdi>
              </>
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
