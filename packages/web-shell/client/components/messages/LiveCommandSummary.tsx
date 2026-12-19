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

// A credential name must contain a core credential word (or a known
// compound such as `accessToken`/`SECRETKEY`) and carry no benign metadata
// word (`token_count`, `token_endpoint`, `--password-stdin`, ...). `auth` only
// qualifies as a whole word so `oauth`/`--oauth-provider` stay intact, and a
// bare `auth` assignment holding a mode word (`auth=none`) is not a credential.
const CREDENTIAL_WORD =
  /^(?:auth|\w*(?:token|secret|password|passwd|passphrase|credentials?)\d*|(?:api|private|access|signing|secret)key|passwordhash)$/;
const BENIGN_WORD =
  /^(?:count|limit|type|expiry|policy|name|helper|required|algorithm|status|version|enabled|mode|method|scheme|provider|endpoint|url|uri|file|path|issuer|ttl|length|usage|format|flow|store|stdin|min|max|scopes)$/;
// `header` is metadata (`api_key_header=X-API-Key`) unless the name also says
// auth, where it carries the credential (`--auth-header`, `authorizationHeader`).
const BENIGN_HEADER_WORD = /^header$/;
const SHORT_CREDENTIAL_FLAG = /^(?:pass|pwd|pat|auth)$/;
// Short names only qualify as assignment keys (`DB_PASS=`, `GITHUB_PAT=`);
// as flags they are matched by whole name so `--passive`/`--patch` stay intact.
const SHORT_ASSIGNMENT_WORD = /^(?:pass|pwd|pat)$/;
const PATH_VALUE = /["']?(?:\/|~|\.\.?\/|[A-Za-z]:[\\/])/y;
// A bare `auth` key carries a mode (`auth=none`), not a secret — but only when
// the value really is a mode word, so `auth=<token>` still masks.
const AUTH_MODE_VALUE =
  /(?:none|basic|bearer|digest|negotiate|ntlm|kerberos|oauth|oauth2|pkce|saml|jwt|apikey|api-key|anonymous|token|false|true|off|on|disabled|enabled)(?![\w-])/iy;
const SCHEME =
  /(?:Basic|Bearer|Digest|Negotiate|Token|AWS4-HMAC-SHA256)[ \t,]+/iy;
const UNQUOTED_VALUE = /[^\s,;]+/y;
const ASSIGNMENT_CANDIDATE = /(?<![\w-])([\w-]+)(?![\w-])(["']?\s*[=:]+\s*)/g;
const FLAG_CANDIDATE = /(^|[\s"'=(,:;|&])(--?[\w-]+)(?![\w-])([ \t]+)(?![=:])/g;

function identifierWords(identifier: string) {
  return identifier
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

function isAuthorizationIdentifier(identifier: string) {
  const words = identifierWords(identifier);
  return (
    words.includes('authorization') &&
    !words.some((word) => BENIGN_WORD.test(word))
  );
}

function isCredentialIdentifier(identifier: string, isFlag: boolean) {
  const words = identifierWords(identifier);
  if (!words.length || words.some((word) => BENIGN_WORD.test(word))) {
    return false;
  }
  const saysAuth = words.includes('auth') || words.includes('authorization');
  if (!saysAuth && words.some((word) => BENIGN_HEADER_WORD.test(word))) {
    return false;
  }
  if (
    isFlag &&
    SHORT_CREDENTIAL_FLAG.test(identifier.replace(/^-+/, '').toLowerCase())
  ) {
    return true;
  }
  return words.some(
    (word, index) =>
      CREDENTIAL_WORD.test(word) ||
      (index > 0 && CREDENTIAL_WORD.test((words[index - 1] ?? '') + word)),
  );
}

function isAuthModeAssignment(identifier: string, line: string, start: number) {
  const words = identifierWords(identifier);
  return (
    words.length === 1 &&
    words[0] === 'auth' &&
    Boolean(stickyMatch(AUTH_MODE_VALUE, line, start))
  );
}

function isShortAssignmentIdentifier(identifier: string) {
  const words = identifierWords(identifier);
  const last = words.at(-1) ?? '';
  return (
    SHORT_ASSIGNMENT_WORD.test(last) &&
    !words.some((word) => BENIGN_WORD.test(word))
  );
}

function stickyMatch(pattern: RegExp, line: string, index: number) {
  pattern.lastIndex = index;
  const match = pattern.exec(line);
  return match && match.index === index ? match[0] : undefined;
}

function closingQuoteIndex(line: string, start: number, quote: string) {
  let index = start;
  while (index < line.length) {
    if (line[index] === '\\') {
      index += 2;
      continue;
    }
    if (line[index] === quote) return index;
    index += 1;
  }
  return line.length;
}

function authorizationValueMask(line: string, start: number) {
  if (start >= line.length) return undefined;
  let index = start;
  const quote = line[index] === '"' || line[index] === "'" ? line[index] : '';
  if (quote) index += 1;
  const scheme = stickyMatch(SCHEME, line, index) ?? '';
  index += scheme.length;
  const end = quote
    ? closingQuoteIndex(line, index, quote)
    : (() => {
        const nextQuote = line.indexOf('"', index);
        return nextQuote < 0 ? line.length : nextQuote;
      })();
  if (end <= start) return undefined;
  return { text: `${quote}${scheme}…`, end };
}

function credentialValueMask(line: string, start: number) {
  if (start >= line.length) return undefined;
  const first = line[start];
  if (first === '"' || first === "'") {
    const end = closingQuoteIndex(line, start + 1, first);
    return {
      text: '…',
      end: end < line.length ? end + 1 : line.length,
    };
  }
  const scheme = stickyMatch(SCHEME, line, start);
  if (scheme) return { text: `${scheme}…`, end: line.length };
  const value = stickyMatch(UNQUOTED_VALUE, line, start);
  if (!value) return undefined;
  return { text: '…', end: start + value.length };
}

function redactAssignments(line: string) {
  let out = '';
  let copied = 0;
  let match: RegExpExecArray | null;
  ASSIGNMENT_CANDIDATE.lastIndex = 0;
  while ((match = ASSIGNMENT_CANDIDATE.exec(line))) {
    const key = match[1];
    if (!key) continue;
    const valueStart = ASSIGNMENT_CANDIDATE.lastIndex;
    const authorization = isAuthorizationIdentifier(key);
    const credential =
      !authorization &&
      isCredentialIdentifier(key, key.startsWith('-')) &&
      !isAuthModeAssignment(key, line, valueStart);
    // `PWD=/home/user` is a directory, not a password.
    const shortAssignment =
      !authorization &&
      !credential &&
      isShortAssignmentIdentifier(key) &&
      !stickyMatch(PATH_VALUE, line, valueStart);
    if (!authorization && !credential && !shortAssignment) continue;
    const masked = authorization
      ? authorizationValueMask(line, valueStart)
      : credentialValueMask(line, valueStart);
    if (!masked) continue;
    out += line.slice(copied, valueStart);
    out += masked.text;
    copied = masked.end;
    ASSIGNMENT_CANDIDATE.lastIndex = masked.end;
  }
  return copied === 0 ? line : out + line.slice(copied);
}

function redactFlags(line: string) {
  let out = '';
  let copied = 0;
  let match: RegExpExecArray | null;
  FLAG_CANDIDATE.lastIndex = 0;
  while ((match = FLAG_CANDIDATE.exec(line))) {
    const boundary = match[1] ?? '';
    const flag = match[2];
    if (!flag) continue;
    const flagEnd = match.index + boundary.length + flag.length;
    if (!isCredentialIdentifier(flag, true)) {
      FLAG_CANDIDATE.lastIndex = flagEnd;
      continue;
    }
    const valueStart = FLAG_CANDIDATE.lastIndex;
    const masked = credentialValueMask(line, valueStart);
    if (!masked) continue;
    out += line.slice(copied, valueStart);
    out += masked.text;
    copied = masked.end;
    FLAG_CANDIDATE.lastIndex = masked.end;
  }
  return copied === 0 ? line : out + line.slice(copied);
}

function redactLiveTail(line: string) {
  const prepared = line
    .replace(/\b((?:set-)?cookie\s*[:=]\s*)[^"\r\n]+/gi, '$1…')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer …')
    .replace(
      /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^/\s:?#]*):[^/\s?#]+@/gi,
      '$1:…@',
    )
    .replace(
      /(^|[\s"'=(])(-u[ \t]*|--user(?:[ \t]+|=))(?!\d+(?::\d+)+(?:[\s,;]|$))("(?:[^"\\:]|\\.)*:(?:[^"\\]|\\.)*(?:"|$)|'(?:[^'\\:]|\\.)*:(?:[^'\\]|\\.)*(?:'|$)|[^\s:]*:[^\s,;"]+|[^\s:]+:)/gi,
      '$1$2…',
    );
  // Hoisted once per line: rescanning the prefix per match is quadratic.
  const sqlClientIndex =
    /\b(?:mysql|mariadb)[\w-]*/i.exec(prepared)?.index ?? -1;
  return redactFlags(
    redactAssignments(
      // Attached `-p<password>` must be masked before the flag scanner, or
      // `-psecret` reads as a credential flag name and eats the next word.
      prepared.replace(
        /(^|[\s"'=(,:;|&])(-p)(?![\s-])(?:"(?:[^"\\]|\\.)*(?:"|$)|'(?:[^'\\]|\\.)*(?:'|$)|[^\s"']+)/g,
        (match, boundary: string, flag: string, offset: number) =>
          sqlClientIndex >= 0 && sqlClientIndex < offset
            ? `${boundary}${flag}…`
            : match,
      ),
    ),
  )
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
