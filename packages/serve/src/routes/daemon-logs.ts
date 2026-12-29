/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonLogEntry,
  DaemonLogLevelFilter,
  DaemonLogsResponse,
} from '@qwen-code/sdk/daemon';
import type { Application, Request, RequestHandler } from 'express';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { scanForSecrets } from '@qwen-code/qwen-code-core/memory/secret-scanner.js';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { openNoFollowRegularFileForRead } from '../no-follow-open.js';

export const DEFAULT_DAEMON_LOG_TAIL_LINES = 200;
export const MAX_DAEMON_LOG_TAIL_LINES = 500;
export const MAX_DAEMON_LOG_SEARCH_LENGTH = 200;
export const MAX_DAEMON_LOG_READ_BYTES = 512 * 1024;

export interface DaemonLogsRouteDeps {
  daemonLog?: DaemonLogger;
  runtimeToken?: string;
}

type ParsedLogsQuery =
  | {
      ok: true;
      tailLines: number;
      level?: DaemonLogLevelFilter;
      search?: string;
    }
  | {
      ok: false;
      code: 'invalid_tail_lines' | 'invalid_log_level' | 'invalid_log_search';
      error: string;
    };

const VALID_LEVELS = new Set<DaemonLogLevelFilter>(['INFO', 'WARN', 'ERROR']);
const DAEMON_LOG_HEADER_RE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) \[(INFO|WARN|ERROR)\] \[DAEMON\] ([\s\S]*)$/;
// Rejects ASCII C0 controls and DEL so user input cannot inject line breaks or
// terminal escapes into query handling.
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

// Linear-time redaction patterns (no nested quantifiers or catastrophic
// backtracking). Applied BEFORE search filtering so callers cannot probe
// secret values via `?search=`. Closing quotes are optional at end-of-line so
// truncated log lines with unclosed quotes still redact through the line end.
const ESCAPED_QUOTED_VALUE =
  '(?:"(?:[^"\\\\\\r\\n]|\\\\.)*(?:"|\\\\?$)|\'(?:[^\'\\\\\\r\\n]|\\\\.)*(?:\'|\\\\?$))';
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

// Escaped separator tokens (`\x3a`, `\072`, `\u{3d}`, …) must not also match
// as whitespace, or `WS* SEP WS*` becomes ambiguous and scans quadratically.
const AUTH_WS_TOKEN_SRC =
  '(?:[\\s\\x00-\\x1f\\x7f-\\x9f]|\\\\+u\\{(?!0{0,8}3[ad]\\})[0-9a-fA-F]{1,6}\\}|\\\\+x\\{(?!0{0,8}3[ad]\\})[0-9a-fA-F]{1,6}\\}|\\\\+x(?!3[ad])(?!25)[0-9a-fA-F]{2}|\\\\+(?!0?7[25])[0-7]{1,3}|\\\\+[tnrfvbea]|\\\\+c[A-Za-z]|\\\\+u(?!003[ad])(?!0025)(?!0{6}3[ad])[0-9a-fA-F]{4}|\\\\+N\\{U\\+(?!0*3[ad]\\})[0-9a-fA-F]{1,6}\\}|\\\\+N\\{[A-Za-z][A-Za-z -]{0,40}\\})';
const AUTH_SCHEME_SEP_SRC = `(?:${AUTH_WS_TOKEN_SRC})+`;
const AUTH_WS_OR_EMPTY_SRC = `(?:${AUTH_WS_TOKEN_SRC})*`;

const BEARER_OR_BASIC_RE =
  /\b(Bearer|Basic)\s+(?:[A-Za-z0-9._~+/=:-]{6,}|[A-Za-z0-9._~+/=:-]*:[A-Za-z0-9._~+/=:-]+)/gi;
const STANDALONE_BEARER_QUOTED_PREFIX_RE = new RegExp(
  `\\b(?:Bearer|Basic)(${AUTH_WS_OR_EMPTY_SRC})`,
  'gi',
);
const BEARER_UNQUOTED_TOKEN_RE = /[A-Za-z0-9._~+/=:-]+/y;
// Bounded scheme length (RFC 3986 schemes are short) keeps worst-case matching
// linear. The username charset excludes ':' while the greedy password charset
// allows '@', so both userinfo fields stay linear and an embedded '@' in the
// password closes at the last '@' before the host path/whitespace, not the first.
const URL_USERINFO_RE =
  /(?<![A-Za-z0-9+.-])(?!(?<=\\)(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}))([a-z][a-z0-9+.-]{0,31}(?:\\*:|\\+u003a|\\+U0{6}3a|\\+N\{U\+0*3a\}|\\+x3a|\\+0?72|%3a|\\+u\{0{0,8}3a\}|\\+x\{0{0,8}3a\}|&#0*58;?|&#x0*3a;?|&colon;?|(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\+u0025|\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\+u0025|\\+x25)*(?:3a|\s*:|\\+u003a|\\+x3a|\\+0?72|&#0*58;?|&#x0*3a;?|&colon;?))(?:\\*\/|\\+u002f)(?:\\*\/|\\+u002f))((?:\\.|[^:/\\\s])*)(?::((?:\\.|[^/\\\s])*))?@/gi;
const AUTH_HEADER_QUOTED_PREFIX_RE = new RegExp(
  `["']?(?:proxy-)?authorization["']?${AUTH_WS_OR_EMPTY_SRC}(?:\\\\*[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|%3[ad]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?|(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*(?:(?:${AUTH_WS_TOKEN_SRC})+(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*)*(?:3[ad]|${AUTH_WS_OR_EMPTY_SRC}(?:[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?)))${AUTH_WS_OR_EMPTY_SRC}(?:(?:Bearer|Basic|Token|Digest)${AUTH_SCHEME_SEP_SRC})?`,
  'gi',
);

function escapedQuotedValueEnd(line: string, quoteIndex: number): number {
  const quote = line[quoteIndex]!;
  let i = quoteIndex + 1;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '\\') {
      if (i + 1 >= line.length) return line.length;
      const next = line[i + 1]!;
      if (next === '\r' || next === '\n') return -1;
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    if (ch === '\r' || ch === '\n') return -1;
    i += 1;
  }
  return line.length;
}

function firstPositionAtOrAfter(positions: number[], target: number): number {
  let lo = 0;
  let hi = positions.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (positions[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo < positions.length ? positions[lo]! : -1;
}

// URL/entity quote spellings (`%22`, `&quot;`, `&#34;`, `&#x22;`) around an
// authorization value are decoded by the writer; redact their span linearly.
const ENTITY_AUTH_QUOTE_PREFIX_RE =
  /(?:proxy-)?authorization[ \t]*(?:[:=]|\\+u003[ad]|\\+x3[ad]|%3[ad])[ \t]*(?:(?:Bearer|Basic|Token|Digest)[ \t]+)?/gi;
const ENTITY_AUTH_QUOTES = ['&quot;', '&#x22;', '&#34;', '%22'];

function redactEntityQuotedAuthorizationValues(line: string): string {
  if (!/(?:proxy-)?authorization/i.test(line)) return line;
  const lowerLine = line.toLowerCase();
  let out = '';
  let cursor = 0;
  let changed = false;
  let pos = 0;
  while (pos < line.length) {
    ENTITY_AUTH_QUOTE_PREFIX_RE.lastIndex = pos;
    const match = ENTITY_AUTH_QUOTE_PREFIX_RE.exec(line);
    if (!match) break;
    const prefixEnd = match.index + match[0].length;
    const lowerTail = lowerLine.slice(prefixEnd, prefixEnd + 6);
    let opener = '';
    for (const candidate of ENTITY_AUTH_QUOTES) {
      if (lowerTail.startsWith(candidate)) {
        opener = line.slice(prefixEnd, prefixEnd + candidate.length);
        break;
      }
    }
    if (!opener) {
      pos = prefixEnd;
      continue;
    }
    const contentStart = prefixEnd + opener.length;
    const closeIndex = lowerLine.indexOf(opener.toLowerCase(), contentStart);
    if (closeIndex < 0) {
      out += line.slice(cursor, contentStart) + '[REDACTED]';
      cursor = line.length;
      changed = true;
      break;
    }
    out += line.slice(cursor, contentStart) + '[REDACTED]';
    cursor = closeIndex;
    changed = true;
    pos = closeIndex + opener.length;
  }
  return changed ? out + line.slice(cursor) : line;
}

// Linear-time replacement for the former nested-quantifier auth-quoted rule:
// jump straight to the next quote with O(1) boundary checks instead of
// re-scanning unquoted tokens to end-of-line for every authorization mention.
function redactAuthorizationHeaderQuotedValue(line: string): string {
  let quotes: number[] | null = null;
  let foreignWhitespace: number[] | null = null;
  let out = '';
  let lastCopied = 0;
  let cursor = 0;
  let changed = false;
  while (cursor < line.length) {
    AUTH_HEADER_QUOTED_PREFIX_RE.lastIndex = cursor;
    const match = AUTH_HEADER_QUOTED_PREFIX_RE.exec(line);
    if (!match) break;
    const prefixEnd = match.index + match[0].length;
    if (quotes === null || foreignWhitespace === null) {
      quotes = [];
      foreignWhitespace = [];
      for (let index = 0; index < line.length; index += 1) {
        const ch = line[index]!;
        if (ch === '"' || ch === "'") quotes.push(index);
        else if (ch !== ' ' && ch !== '\t' && /\s/.test(ch)) {
          foreignWhitespace.push(index);
        }
      }
    }
    const quoteIndex = firstPositionAtOrAfter(quotes, prefixEnd);
    if (quoteIndex < 0) break;
    const foreignIndex = firstPositionAtOrAfter(foreignWhitespace, prefixEnd);
    const clean = foreignIndex < 0 || foreignIndex >= quoteIndex;
    const boundary =
      quoteIndex === prefixEnd ||
      line[quoteIndex - 1] === ' ' ||
      line[quoteIndex - 1] === '\t';
    if (clean && boundary) {
      const valueEnd = escapedQuotedValueEnd(line, quoteIndex);
      if (valueEnd > quoteIndex) {
        out += line.slice(lastCopied, quoteIndex) + '"[REDACTED]"';
        lastCopied = valueEnd;
        cursor = valueEnd;
        changed = true;
        continue;
      }
    }
    cursor = match.index + 1;
  }
  if (!changed) return line;
  out += line.slice(lastCopied);
  return out;
}
// Prefix-aware header names (`x_authorization`, `http_authorization`,
// `proxy-authorization`): the literal `authorization` starts the match (fast
// literal scan), and `_`/`-` before it is accepted as a prefixed-name
// boundary; any prefix text stays outside the replaced span.
const AUTH_HEADER_PREFIX_SRC = `(?:(?<![A-Za-z0-9])|(?<=[_-])|(?<=\\\\u002[27])|(?<=\\\\n)|(?<=\\\\r)|(?<=\\\\t))((?:proxy-)?authorization["']?${AUTH_WS_OR_EMPTY_SRC}(?:\\\\*[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|%3[ad]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?|(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*(?:(?:${AUTH_WS_TOKEN_SRC})+(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*)*(?:3[ad]|${AUTH_WS_OR_EMPTY_SRC}(?:[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?)))${AUTH_WS_OR_EMPTY_SRC})`;
const DIGEST_AUTH_RE = new RegExp(
  `${AUTH_HEADER_PREFIX_SRC}Digest${AUTH_SCHEME_SEP_SRC}[^\\r\\n]*`,
  'gi',
);
const AUTH_HEADER_UNQUOTED_RE = new RegExp(
  `${AUTH_HEADER_PREFIX_SRC}(?!\\[REDACTED\\](?![A-Za-z0-9_])|["']|\\\\+["']|\\\\+u002[27]|(?:Bearer|Basic|Token|Digest)${AUTH_SCHEME_SEP_SRC}(?:\\[REDACTED\\](?![A-Za-z0-9_])|["']|\\\\+["']|\\\\+u002[27]))(?:(?:Bearer|Basic|Token|Digest)${AUTH_SCHEME_SEP_SRC})?(?=\\S)`,
  'gi',
);
// Unknown RFC 7235 auth schemes (`Negotiate`, `AWS4-HMAC-SHA256`, `OAuth`,
// `SCRAM-SHA-256`, …) carry credentials after the scheme word; the known
// scheme branch above stops at whitespace, so consume through end of line.
const AUTH_HEADER_UNKNOWN_SCHEME_RE = new RegExp(
  `${AUTH_HEADER_PREFIX_SRC}(?!(?:Bearer|Basic|Token|Digest)\\b)(?!\\[REDACTED\\](?![A-Za-z0-9_])|["']|\\\\+["']|\\\\+u002[27])([A-Za-z0-9!#$%&'*+.^_\`|~-]+${AUTH_SCHEME_SEP_SRC})([^\\r\\n]+?)`,
  'gi',
);
// Matches multi-pair HTTP Cookie / Set-Cookie headers (`Cookie: a=1; b="x y"`)
// without crossing into subsequent space-separated log fields. Space-containing
// cookie pair names (`api key`, multi-word keys of any length) are handled
// fail-closed by the Cookie pre-pass before this pattern runs.
const COOKIE_PAIR = `(?:\\[REDACTED\\][A-Za-z0-9_][A-Za-z0-9_.-]*|[^\\s,;="'&}\\]]+=${ESCAPED_QUOTED_VALUE}|[^\\s,;="'&}\\]]+=(?:[^\\s,;"']|,(?=[^\\s]))*|${ESCAPED_QUOTED_VALUE}|[^\\s,;="'&}\\]]+(?=[\\s,;}\\]]|$)(?!\\s+[^\\s,;="'&}\\]]+\\s*=))`;
const COOKIE_HEADER_UNQUOTED_RE = new RegExp(
  `((?:(?<![A-Za-z0-9])|(?<=\\\\u002[27])|(?<=\\\\n)|(?<=\\\\r)|(?<=\\\\t))(?:set-)?cookie${AUTH_WS_OR_EMPTY_SRC}(?:\\\\*:|\\\\+u003a|\\\\+U0{6}3a|\\\\+N\\{U\\+0*3a\\}|\\\\+x3a|\\\\+0?72|%3a|\\\\+u\\{0{0,8}3a\\}|\\\\+x\\{0{0,8}3a\\}|&#0*58;?|&#x0*3a;?|&colon;?|(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*(?:(?:${AUTH_WS_TOKEN_SRC})+(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*)*(?:3a|${AUTH_WS_OR_EMPTY_SRC}(?::|\\\\+u003a|\\\\+U0{6}3a|\\\\+N\\{U\\+0*3a\\}|\\\\+x3a|\\\\+0?72|\\\\+u\\{0{0,8}3a\\}|\\\\+x\\{0{0,8}3a\\}|&#0*58;?|&#x0*3a;?|&colon;?)))${AUTH_WS_OR_EMPTY_SRC})(?!\\[REDACTED\\](?![A-Za-z0-9_]))${COOKIE_PAIR}(?:[ \\t]*;+[ \\t]*${COOKIE_PAIR})*`,
  'gi',
);
const SENSITIVE_KEY_ALT =
  '(?:(?:aws[_-]?)?secret[_-]?key(?:[_-]?base)?|aws[_-]?secret[_-]?access[_-]?key|secret[_-]?access[_-]?key|access[_-]?key|api[_-]?key|account[_-]?key|secret[_-]?value|connection[_-]?string|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|runtime[_-]?token|session[_-]?token|bearer[_-]?token|csrf[_-]?token|token|session|sid|password|passphrase|passwd|pwd|pass|credentials?|secret|client[_-]?secret|private[_-]?key|cookie(?!\\s*:)|set-cookie(?!\\s*:)|x-api-key|x-auth-token)';
// Keys separate their words with spaces as well as `_` or `-` (`api key`,
// `x api key`), so both passes accept the same spellings.
const SENSITIVE_KEY_ALT_FLEX = SENSITIVE_KEY_ALT.replace(
  /\[_-\]\?|-/g,
  '[\\s_-]*',
);
// No left boundary guard: composite keys (`dbPassword`, `webhookSecret`,
// `jwtSecretKey`) must match from their sensitive suffix, keeping the prefix in
// the key name. Over-redacting a word that merely ends in a sensitive token is
// the fail-safe direction; leaking the value is not.
// A JSON-encoded log field keeps the key bare while the value's quotes are
// escaped (`error: 'upstream password="v" refused'` serialized as
// `password=\"v\"`). The escaped scanner reads this shape: this pattern marks
// where a sensitive bare key ends right before an escaped quote token.
const BARE_KEY_BEFORE_ESCAPED_VALUE_RE = new RegExp(
  `(["']?(?:${SENSITIVE_KEY_ALT_FLEX}|(?:proxy-)?authorization)["']?(?:\\s|\\\\+c[A-Za-z])*(?:\\\\*[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|%3[ad]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?|(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*(?:(?:${AUTH_WS_TOKEN_SRC})+(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*)*(?:3[ad]|${AUTH_WS_OR_EMPTY_SRC}(?:[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?)))\\s*(?:(?:Bearer|Basic|Token|Digest)\\s+)?)(?=\\\\+["']|\\\\+u002[27]|\\\\+x2[27]|\\\\+u\\{0*2[27]\\}|\\\\+x\\{0*2[27]\\})`,
  'gi',
);
const SENSITIVE_KV_QUOTED_RE = new RegExp(
  `(["']?${SENSITIVE_KEY_ALT_FLEX}["']?(?:\\s|\\\\+c[A-Za-z])*(?:\\\\*[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|%3[ad]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?|(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*(?:(?:${AUTH_WS_TOKEN_SRC})+(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*)*(?:3[ad]|${AUTH_WS_OR_EMPTY_SRC}(?:[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?)))\\s*)${ESCAPED_QUOTED_VALUE}`,
  'gi',
);
// Quoted keys (`"token":674829135`) reach the unquoted pass when their value is
// not a string; the lookahead keeps an escaped-quoted value from being split
// into its leading backslash.
const SENSITIVE_KV_UNQUOTED_RE = new RegExp(
  `(["']?${SENSITIVE_KEY_ALT_FLEX}["']?(?:\\s|\\\\+c[A-Za-z])*(?:\\\\*[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|%3[ad]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?|(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*(?:(?:${AUTH_WS_TOKEN_SRC})+(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*)*(?:3[ad]|${AUTH_WS_OR_EMPTY_SRC}(?:[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?)))\\s*)(?!\\[REDACTED\\]|["']|\\\\+["']|\\\\+u002[27])(?=\\S)`,
  'gi',
);
// JSON-escaped pairs (`{\"password\":\"v\"}`, deeper `\\\"…\\\"`, `\u0022…`)
// hide the colon behind escapes, so the plain patterns never reach them.
// Escaped keys are free-form text (`auth/api_key`, `api key`, `用户password`).
const ESCAPED_KEY_SUFFIX_RE = new RegExp(
  `(?:${SENSITIVE_KEY_ALT_FLEX}|(?:proxy-)?authorization)$`,
  'i',
);
const ESCAPED_COLON_RE =
  /(?:\s|\\+c[A-Za-z])*(?:\\*[:=]|\\+u003[ad]|\\+U0{6}3[ad]|\\+N\{U\+0*3[ad]\}|\\+x3[ad]|\\+0?7[25]|%3[ad]|\\+u\{0{0,8}3[ad]\}|\\+x\{0{0,8}3[ad]\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?|(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\+u0025|\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\+u0025|\\+x25)*(?:3[ad]|\s*[:=]|\\+u003[ad]|\\+x3[ad]|\\+0?7[25]|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?))(?:\s|\\+c[A-Za-z])*/iy;
const SK_TOKEN_RE = /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g;
const GITHUB_TOKEN_RE = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/g;
const GITHUB_PAT_RE = /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g;
const AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const ALIBABA_KEY_RE = /\bLTAI[A-Za-z0-9]{12,}\b/g;
const GCP_API_KEY_RE = /\bAIza[\w-]{35,}/g;
const SLACK_TOKEN_RE = /\bxox[baprs]-[A-Za-z0-9-]{10,}/g;
const AWS_QUERY_SIGNATURE_RE =
  /\b(X-Amz-(?:Signature|Credential|Security-Token)=)[^&\s"'<>]+/gi;
const AZURE_QUERY_SIGNATURE_RE =
  /((?:[?&]|&amp;|&#0*38;?|&#x0*26;?|%26|\\{1,16}u0026|\\{1,16}x26|%3f|\\{1,16}u003f|\\{1,16}x3f)sig(?:=|%3d|\\{1,16}u003d|\\{1,16}x3d))(?:(?!%26)[^&\s"'<>}])+/gi;
const JWT_TOKEN_RE =
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const GLUED_AFTER_REDACTED_QUOTE_RE =
  /(["']\[REDACTED\]\\*["'])(?![A-Za-z_][A-Za-z0-9_.-]*=|[A-Za-z][A-Za-z0-9+.-]*:\/\/)([A-Za-z0-9_]+(?:[._/-][A-Za-z0-9_]+)*)/g;
// RFC 4716 SSH2 armor uses four dashes and a space; only private-key armor is
// secret, so `---- BEGIN SSH2 PUBLIC KEY ----` must stay untouched.
const PEM_PRIVATE_KEY_BEGIN_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|---- BEGIN SSH2 (?:ENCRYPTED )?PRIVATE KEY ----/i;
const PEM_PRIVATE_KEY_BEGIN_SCAN_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|---- BEGIN SSH2 (?:ENCRYPTED )?PRIVATE KEY ----/gi;
const PEM_PRIVATE_KEY_END_SCAN_RE =
  /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|---- END SSH2 (?:ENCRYPTED )?PRIVATE KEY ----/gi;

function findFrom(
  re: RegExp,
  text: string,
  from: number,
): RegExpExecArray | null {
  re.lastIndex = from;
  const match = re.exec(text);
  re.lastIndex = 0;
  return match;
}

type EscapedQuoteToken = {
  start: number;
  end: number;
  run: number;
  unicode: boolean;
  char: string;
};

// Each extra JSON.stringify doubles every backslash, so a structural quote at
// the opener's depth carries `run` backslashes while a quote one level deeper
// carries `2 * (run + 1) - 1` (`\u0022` spells it `2 * run`). Comparing runs
// modulo that doubling closes a value at its own depth even when the value ends
// in literal backslashes, and keeps deeper inner quotes inside the span.
function closesEscapedValue(
  open: EscapedQuoteToken,
  token: EscapedQuoteToken,
): boolean {
  if (token.unicode !== open.unicode || token.char !== open.char) {
    return false;
  }
  const period = 2 * (open.unicode ? open.run : open.run + 1);
  return token.run % period === open.run;
}

// A deeper-run token is ambiguous: it is either the value's close after
// trailing literal backslashes (`abc\\\"`) or a literal backslash immediately
// before an inner quote (`prefix\\\\\"tail`). Only line end / closing
// punctuation or the validated `; status=<3 digits>` trailer may close it
// safely; arbitrary `key=value` text could be the truncated tail of an
// unclosed secret and fails closed. A comma plus a sensitive same-depth
// sibling key also decides it.
function isBenignTrailingTail(line: string, from: number): boolean {
  let cursor = from;
  while (
    cursor < line.length &&
    (line[cursor] === '}' ||
      line[cursor] === ']' ||
      line[cursor] === ')' ||
      line[cursor] === '"' ||
      line[cursor] === "'")
  ) {
    cursor += 1;
  }
  const rest = line.slice(cursor);
  return rest.length === 0 || /^[ \t]*status=[0-9]{3}[ \t\r]*$/.test(rest);
}

function classifyStructuralTail(
  line: string,
  end: number,
): 'none' | 'safe' | 'ambiguous' {
  let cursor = end;
  while (
    cursor < line.length &&
    (line[cursor] === ' ' || line[cursor] === '\t' || line[cursor] === '\r')
  ) {
    cursor += 1;
  }
  if (cursor >= line.length) return 'safe';
  if (!/[}\])"';]/.test(line[cursor]!)) return 'none';
  return isBenignTrailingTail(line, cursor + 1) ? 'safe' : 'ambiguous';
}

function valueEndBefore(
  open: EscapedQuoteToken,
  closingToken: EscapedQuoteToken,
): number {
  // Keep the closing escape itself; backslashes ahead of it belong to the
  // value and must not survive redaction.
  const closingBodyLength =
    closingToken.end - closingToken.start - closingToken.run;
  return Math.max(
    closingToken.start,
    closingToken.end - (open.run + closingBodyLength),
  );
}

function isDeeperToken(
  open: EscapedQuoteToken,
  token: EscapedQuoteToken,
): boolean {
  return token.run > open.run;
}

function isGluedToDeeperToken(
  tokens: EscapedQuoteToken[],
  index: number,
  open: EscapedQuoteToken,
): boolean {
  const prev = index > 0 ? tokens[index - 1]! : undefined;
  return (
    !!prev && prev.end === tokens[index]!.start && isDeeperToken(open, prev)
  );
}

// Log writers that escape quotes without doubling backslashes spell a
// backslash-terminated value's close one level deeper (`abc\\\"`), followed by
// a comma and a fresh quote at the opener's depth. An inner quote followed by
// more value text must stay inside.
function siblingFieldKey(
  line: string,
  tokens: EscapedQuoteToken[],
  index: number,
  open: EscapedQuoteToken,
): string | null {
  let cursor = tokens[index]!.end;
  while (cursor < line.length && /\s/.test(line[cursor]!)) {
    cursor += 1;
  }
  if (line[cursor] !== ',') {
    return null;
  }
  cursor += 1;
  while (cursor < line.length && /\s/.test(line[cursor]!)) {
    cursor += 1;
  }
  const next = tokens[index + 1];
  const nextClose = tokens[index + 2];
  if (
    !next ||
    next.start !== cursor ||
    next.run !== open.run ||
    next.unicode !== open.unicode ||
    !nextClose ||
    !closesEscapedValue(next, nextClose)
  ) {
    return null;
  }
  ESCAPED_COLON_RE.lastIndex = nextClose.end;
  if (ESCAPED_COLON_RE.exec(line) === null) {
    return null;
  }
  return line.slice(next.end, nextClose.start).replace(/\\+$/, '');
}

function closesBeforeSiblingField(
  line: string,
  tokens: EscapedQuoteToken[],
  index: number,
  open: EscapedQuoteToken,
): boolean {
  return siblingFieldKey(line, tokens, index, open) !== null;
}

function closesBeforeSensitiveSiblingField(
  line: string,
  tokens: EscapedQuoteToken[],
  index: number,
  open: EscapedQuoteToken,
): boolean {
  const key = siblingFieldKey(line, tokens, index, open);
  return (
    key !== null &&
    key.length > 0 &&
    !key.includes(':') &&
    ESCAPED_KEY_SUFFIX_RE.test(key)
  );
}

// One left-to-right pass: a backslash run is consumed whole, so a long run
// without a trailing quote costs its own length instead of being re-tested from
// every offset (which is quadratic and stalls the daemon event loop).
function collectEscapedQuoteTokens(line: string): EscapedQuoteToken[] {
  const tokens: EscapedQuoteToken[] = [];
  let index = 0;
  while (index < line.length) {
    if (line[index] !== '\\') {
      index += 1;
      continue;
    }
    const start = index;
    while (index < line.length && line[index] === '\\') {
      index += 1;
    }
    const run = index - start;
    const quote = line[index];
    if (quote === '"' || quote === "'") {
      tokens.push({ start, end: index + 1, run, unicode: false, char: quote });
      index += 1;
      continue;
    }
    const escapeMatch = /^(?:u002[27]|x2[27]|u\{0*2[27]\}|x\{0*2[27]\})/i.exec(
      line.slice(index, index + 16),
    );
    if (escapeMatch) {
      tokens.push({
        start,
        end: index + escapeMatch[0].length,
        run,
        unicode: true,
        char: /22\}?$/.test(escapeMatch[0]) ? '"' : "'",
      });
      index += escapeMatch[0].length;
    }
  }
  return tokens;
}

function isSafeEscapedValueFollowTail(line: string, end: number): boolean {
  let cursor = end;
  while (
    cursor < line.length &&
    (line[cursor] === ' ' || line[cursor] === '\t' || line[cursor] === '\r')
  ) {
    cursor += 1;
  }
  if (cursor >= line.length) return true;
  if (',;)}])\'"'.includes(line[cursor]!)) return true;
  return isSafeFieldTail(line, end);
}

function findEscapedValueEnd(
  line: string,
  tokens: EscapedQuoteToken[],
  openIndex: number,
  open: EscapedQuoteToken,
): { valueEnd: number; next: number } {
  let closing = openIndex + 1;
  let deferredClose: number | null = null;
  while (closing < tokens.length) {
    const token = tokens[closing]!;
    const deeper = isDeeperToken(open, token);
    if (!closesEscapedValue(open, token) && !deeper) {
      if (closesBeforeSiblingField(line, tokens, closing, open)) break;
      closing += 1;
      continue;
    }
    if (token.run === open.run) {
      if (
        isGluedToDeeperToken(tokens, closing, open) &&
        line[token.end] !== undefined &&
        !/[,;}\])]/.test(line[token.end]!)
      ) {
        closing += 1;
        continue;
      }
      if (!isSafeEscapedValueFollowTail(line, token.end)) {
        deferredClose = closing;
        closing += 1;
        continue;
      }
      break;
    }
    const boundary = classifyStructuralTail(line, token.end);
    const sibling =
      boundary === 'none' &&
      closesBeforeSiblingField(line, tokens, closing, open);
    if (boundary === 'none' && !sibling) {
      closing += 1;
      continue;
    }
    if (boundary === 'safe') {
      break;
    }
    if (boundary === 'none') {
      if (closesBeforeSensitiveSiblingField(line, tokens, closing, open)) {
        break;
      }
    }
    return { valueEnd: line.length, next: tokens.length };
  }
  if (closing < tokens.length) {
    return {
      valueEnd: valueEndBefore(open, tokens[closing]!),
      next: closing + 1,
    };
  }
  if (deferredClose !== null) {
    return {
      valueEnd: valueEndBefore(open, tokens[deferredClose]!),
      next: deferredClose + 1,
    };
  }
  return { valueEnd: line.length, next: tokens.length };
}

function findEscapedContainerEnd(
  line: string,
  tokens: EscapedQuoteToken[],
  start: number,
): number {
  const stack: string[] = [];
  let i = start;
  let tokenIndex = firstEscapedTokenAtOrAfter(tokens, start);
  let openQuote: EscapedQuoteToken | null = null;
  while (i < line.length) {
    const token = tokens[tokenIndex];
    if (token && token.start === i) {
      if (openQuote === null) {
        openQuote = token;
      } else if (
        token.char === openQuote.char &&
        token.run === openQuote.run &&
        token.unicode === openQuote.unicode
      ) {
        openQuote = null;
      }
      i = token.end;
      tokenIndex += 1;
      continue;
    }
    if (openQuote !== null) {
      i = token && token.start > i ? token.start : i + 1;
      continue;
    }
    const ch = line[i]!;
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let closed = false;
      while (j < line.length) {
        if (line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (!closed) return -1;
      i = j;
      while (tokenIndex < tokens.length && tokens[tokenIndex]!.start < i) {
        tokenIndex += 1;
      }
      continue;
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch === '{' ? '}' : ']');
      i += 1;
      continue;
    }
    if (ch === '}' || ch === ']') {
      if (stack.pop() !== ch) return -1;
      i += 1;
      if (stack.length === 0) return i;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findClosingEscapedToken(
  tokens: EscapedQuoteToken[],
  openIndex: number,
): number {
  const open = tokens[openIndex];
  if (!open) return -1;
  for (let j = openIndex + 1; j < tokens.length; j += 1) {
    const token = tokens[j]!;
    if (
      token.run === open.run &&
      token.char === open.char &&
      token.unicode === open.unicode
    ) {
      return j;
    }
  }
  return -1;
}

function isEscapedKeyOpenerAt(
  line: string,
  tokens: EscapedQuoteToken[],
  index: number,
): boolean {
  const open = tokens[index];
  const close = tokens[index + 1];
  if (!open || !close) return false;
  if (!closesEscapedValue(open, close) && close.run < open.run) return false;
  const key = line.slice(open.end, close.start).replace(/\\+$/, '');
  if (!key || !/^[A-Za-z_][A-Za-z0-9_. -]*$/.test(key)) return false;
  ESCAPED_COLON_RE.lastIndex = close.end;
  return ESCAPED_COLON_RE.test(line);
}

// Redacts sensitive values between matching escaped quote tokens, so escape
// depth, inner escaped quotes and sibling fields are handled without a greedy
// regex that could swallow the rest of the line.
function redactEscapedJsonPairs(line: string): string {
  const tokens = collectEscapedQuoteTokens(line);
  const closingTokenStarts = new Set<number>();
  {
    const openKinds = new Set<string>();
    for (const token of tokens) {
      const kind = `${token.run}|${token.unicode ? 'u' : 's'}|${token.char}`;
      if (openKinds.has(kind)) {
        openKinds.delete(kind);
        closingTokenStarts.add(token.start);
      } else {
        openKinds.add(kind);
      }
    }
  }
  const bareKeyOpeners = new Set<number>();
  BARE_KEY_BEFORE_ESCAPED_VALUE_RE.lastIndex = 0;
  for (
    let match = BARE_KEY_BEFORE_ESCAPED_VALUE_RE.exec(line);
    match;
    match = BARE_KEY_BEFORE_ESCAPED_VALUE_RE.exec(line)
  ) {
    const opener = match.index + match[0].length;
    if (!closingTokenStarts.has(opener)) {
      bareKeyOpeners.add(opener);
      continue;
    }
    const tokenIndex = firstEscapedTokenAtOrAfter(tokens, opener);
    const token = tokens[tokenIndex];
    if (token && token.start === opener) {
      const nextTokenIndex = tokenIndex + 1;
      const nextToken = tokens[nextTokenIndex];
      const between = line.slice(
        token.end,
        nextToken ? nextToken.start : line.length,
      );
      if (
        between.trim().length > 0 &&
        !(
          isEscapedKeyOpenerAt(line, tokens, nextTokenIndex) &&
          /[,;}\])]\s*$/.test(between)
        )
      ) {
        bareKeyOpeners.add(opener);
      }
    }
  }

  let out = '';
  let cursor = 0;
  let index = 0;
  while (index < tokens.length) {
    const keyOpen = tokens[index]!;
    if (bareKeyOpeners.has(keyOpen.start)) {
      // A bare `password=` key introduced an escaped-quoted value: reuse the
      // depth and boundary rules, and redact through end of line when the
      // closing quote is missing (a record truncated at the write cap).
      const { valueEnd, next } = findEscapedValueEnd(
        line,
        tokens,
        index,
        keyOpen,
      );
      const valueStart = keyOpen.end;
      if (valueEnd > valueStart) {
        out += `${line.slice(cursor, valueStart)}[REDACTED]`;
        cursor = valueEnd;
      }
      index = next;
      continue;
    }
    if (index >= tokens.length - 1) break;
    const keyClose = tokens[index + 1]!;
    ESCAPED_COLON_RE.lastIndex = keyClose.end;
    const colon = ESCAPED_COLON_RE.exec(line);
    if (!colon) {
      index += 1;
      continue;
    }
    // A writer that escapes quotes without doubling backslashes spells a
    // backslash-terminated key's close one level deeper; the separator right
    // after it proves it closes the key rather than being an inner quote.
    const closesKey =
      closesEscapedValue(keyOpen, keyClose) || keyClose.run >= keyOpen.run;
    if (!closesKey) {
      index += 1;
      continue;
    }
    // A key may itself end in escaped backslashes; they are not part of its name.
    const key = line.slice(keyOpen.end, keyClose.start).replace(/\\+$/, '');
    if (!key || key.includes(':') || !ESCAPED_KEY_SUFFIX_RE.test(key)) {
      index += 1;
      continue;
    }
    let valueStart = ESCAPED_COLON_RE.lastIndex;
    const valueOpen = tokens[index + 2];
    let valueEnd: number;
    let next: number;
    let openedWithEscapedQuote = false;
    let unquotedAuthScheme = false;
    if (valueOpen && valueOpen.start === valueStart) {
      openedWithEscapedQuote = true;
      valueStart = valueOpen.end;
      const found = findEscapedValueEnd(line, tokens, index + 2, valueOpen);
      valueEnd = found.valueEnd;
      next = found.next;
    } else if (line[valueStart] === '"' || line[valueStart] === "'") {
      const quotedEnd = escapedQuotedValueEnd(line, valueStart);
      valueEnd = quotedEnd > valueStart ? quotedEnd : line.length;
      next = firstEscapedTokenAtOrAfter(tokens, valueEnd);
    } else if (line[valueStart] === '{' || line[valueStart] === '[') {
      const containerEnd = findEscapedContainerEnd(line, tokens, valueStart);
      if (containerEnd < 0) {
        valueEnd = line.length;
        next = tokens.length;
      } else {
        valueEnd = containerEnd;
        next = firstEscapedTokenAtOrAfter(tokens, valueEnd);
      }
    } else {
      valueEnd = valueStart;
      // Backslashes stay inside the value (a password may be a Windows path);
      // only a quote, comma, brace or whitespace ends an unquoted value.
      while (valueEnd < line.length && !/[,}\s"']/.test(line[valueEnd]!)) {
        valueEnd += 1;
      }
      let extended = false;
      if (valueEnd < line.length) {
        const firstWord = line.slice(valueStart, valueEnd);
        const isAuthScheme =
          /^(?:Bearer|Basic|Token|Digest)$/i.test(firstWord) ||
          /^[A-Z][A-Za-z0-9!#$%&'*+.^_`|~-]*$/.test(firstWord);
        if (isAuthScheme) {
          unquotedAuthScheme = true;
          let credentialStart = valueEnd;
          while (
            credentialStart < line.length &&
            (line[credentialStart] === ' ' || line[credentialStart] === '\t')
          ) {
            credentialStart += 1;
          }
          if (line[credentialStart] === '"' || line[credentialStart] === "'") {
            const quotedEnd = escapedQuotedValueEnd(line, credentialStart);
            valueEnd = quotedEnd > credentialStart ? quotedEnd : line.length;
            extended = true;
          } else if (
            line[credentialStart] === '\\' &&
            (line[credentialStart + 1] === '"' ||
              line[credentialStart + 1] === "'")
          ) {
            const tokenIndex = firstEscapedTokenAtOrAfter(
              tokens,
              credentialStart,
            );
            const open = tokens[tokenIndex];
            if (open && open.start === credentialStart) {
              const closeIndex = findClosingEscapedToken(tokens, tokenIndex);
              valueEnd =
                closeIndex >= 0 ? tokens[closeIndex]!.end : line.length;
              extended = true;
            }
          }
        }
      }
      next = extended
        ? firstEscapedTokenAtOrAfter(tokens, valueEnd)
        : index + 2;
    }
    if (unquotedAuthScheme) {
      valueEnd = line.length;
      next = tokens.length;
    } else if (openedWithEscapedQuote && valueOpen && valueEnd > valueStart) {
      const closingToken = tokens[next - 1];
      if (
        closingToken &&
        closingToken.start >= valueOpen.end &&
        closingToken.run === valueOpen.run &&
        closingToken.unicode === valueOpen.unicode &&
        closingToken.char === valueOpen.char &&
        !isSafeEscapedValueFollowTail(line, closingToken.end)
      ) {
        valueEnd = line.length;
        next = tokens.length;
      }
    }
    if (valueEnd <= valueStart) {
      if (openedWithEscapedQuote && valueOpen) {
        const closingToken = tokens[next - 1];
        if (closingToken && closingToken.run === valueOpen.run) {
          let scan = closingToken.end;
          while (scan < line.length && /\s/.test(line[scan]!)) scan += 1;
          if (scan < line.length && !/[,;}\])[\]]/.test(line[scan]!)) {
            const nextToken = tokens[next];
            const endLimit = nextToken ? nextToken.start : line.length;
            out += `${line.slice(cursor, valueStart)}[REDACTED]`;
            cursor = Math.max(endLimit, valueStart);
            index = nextToken ? next : tokens.length;
            continue;
          }
        }
      }
      index += 1;
      continue;
    }
    out += `${line.slice(cursor, valueStart)}[REDACTED]`;
    cursor = valueEnd;
    index = next;
  }
  return out ? out + line.slice(cursor) : line;
}

const COOKIE_ESCAPED_QUOTE_TOKEN_RE =
  /\\["']|\\u002[27]|\\x2[27]|\\u\{0*2[27]\}|\\x\{0*2[27]\}/i;

function countPrecedingBackslashes(line: string, index: number): number {
  let count = 0;
  for (let i = index - 1; i >= 0 && line[i] === '\\'; i -= 1) {
    count += 1;
  }
  return count;
}

function isUnescapedQuote(line: string, index: number, quote: string): boolean {
  return (
    line[index] === quote && countPrecedingBackslashes(line, index) % 2 === 0
  );
}

function collectUnescapedQuotes(line: string): number[] {
  const positions: number[] = [];
  for (let i = 0; i < line.length; i += 1) {
    if (
      (line[i] === '"' || line[i] === "'") &&
      countPrecedingBackslashes(line, i) % 2 === 0
    ) {
      positions.push(i);
    }
  }
  return positions;
}

interface FieldQuoteSpan {
  open: number;
  close: number;
}

function closesValueAtFieldBoundary(line: string, index: number): boolean {
  if (line[index - 1] !== '=') return false;
  const next = line[index + 1];
  return (
    next === undefined ||
    next === ' ' ||
    next === '\t' ||
    next === ',' ||
    next === '}' ||
    next === ']'
  );
}

function collectFieldQuoteSpans(
  line: string,
  unescapedQuotes: number[],
): FieldQuoteSpan[] {
  const spans: FieldQuoteSpan[] = [];
  let open = -1;
  let kind = '';
  for (const index of unescapedQuotes) {
    const ch = line[index]!;
    const fieldOpener = isFieldQuoteOpener(line, index);
    if (open >= 0) {
      if (
        ch === kind &&
        fieldOpener &&
        closesValueAtFieldBoundary(line, index)
      ) {
        spans.push({ open, close: index });
        open = -1;
        kind = '';
      } else if (fieldOpener) {
        open = index;
        kind = ch;
      } else if (ch === kind) {
        spans.push({ open, close: index });
        open = -1;
        kind = '';
      }
    } else if (fieldOpener) {
      open = index;
      kind = ch;
    } else if (!(index > 0 && /[A-Za-z0-9]/.test(line[index - 1]!))) {
      open = index;
      kind = ch;
    }
  }
  return spans;
}

function findQuotedFieldEnd(spans: FieldQuoteSpan[], position: number): number {
  let lo = 0;
  let hi = spans.length - 1;
  let candidate: FieldQuoteSpan | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid]!.open < position) {
      candidate = spans[mid]!;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return candidate && position < candidate.close ? candidate.close : -1;
}

function firstEscapedTokenAtOrAfter(
  tokens: EscapedQuoteToken[],
  position: number,
): number {
  let lo = 0;
  let hi = tokens.length - 1;
  let result = tokens.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (tokens[mid]!.start >= position) {
      result = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return result;
}

// For a direct (non-field) Cookie header, find where its `;`-separated pairs
// stop before a following space-separated known diagnostic `key=` log field;
// other space-separated `key=value` tokens stay inside the header and fail
// closed. Escaped quote token spans and plain-quoted values stay inside the
// header value. Also reports whether any pair name before `=` contains inner
// whitespace.
const COOKIE_TRAILING_LOG_FIELDS = new Set([
  'status',
  'note',
  'noteKept',
  'message',
  'marker',
  'host',
  'route',
  'state',
  'error',
  'code',
  'reason',
  'level',
  'runId',
  'pid',
  'port',
  'durationMs',
  'method',
  'url',
  'query',
  'requestId',
  'sessionId',
  'workspace',
  'ts',
  'timestamp',
]);

function escapedWhitespacePrefixLenBefore(line: string, index: number): number {
  if (index < 2 || line[index - 2] !== '\\') return 0;
  const ch = line[index - 1];
  return ch === 'n' || ch === 'r' || ch === 't' ? 2 : 0;
}

function findUnquotedCookieHeaderEnd(
  line: string,
  start: number,
  escapedTokens: EscapedQuoteToken[],
  lastSemicolon: number,
  enclosingEscaped: { run: number; unicode: boolean; char: string } | null,
): { end: number; spacedKey: boolean; commaWhitespace: boolean } {
  let inPlainQuote: string | null = null;
  let openEscaped: EscapedQuoteToken | null = null;
  let segmentHasEquals = false;
  let afterEquals = false;
  let inKey = true;
  let keyChars = 0;
  let keyPendingSpace = false;
  let spacedKey = false;
  let commaWhitespace = false;
  const fieldAfter = /[ \t]+([A-Za-z_][A-Za-z0-9_.-]*)=/y;
  const spacedPairAfter = /[ \t]+[A-Za-z_][A-Za-z0-9_.-]*[ \t]*=/y;
  const nextCookieHeader =
    /(?:set-)?cookie\s*(?:\\*:|\\+u003a|\\+U0{6}3a|\\+N\{U\+0*3a\}|\\+x3a|\\+0?72|%3a|\\+u\{0{0,8}3a\}|\\+x\{0{0,8}3a\}|&#0*58;?|&#x0*3a;?|&colon;?|(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\+u0025|\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\+u0025|\\+x25)*(?:3a|\s*:|\\+u003a|\\+x3a|\\+0?72|&#0*58;?|&#x0*3a;?|&colon;?))/iy;
  let tokenIndex = firstEscapedTokenAtOrAfter(escapedTokens, start);
  let i = start;
  while (i < line.length) {
    const token = escapedTokens[tokenIndex];
    if (token && token.start === i) {
      if (openEscaped === null) {
        if (
          enclosingEscaped !== null &&
          token.run === enclosingEscaped.run &&
          token.unicode === enclosingEscaped.unicode &&
          token.char === enclosingEscaped.char &&
          (line[token.end] === undefined ||
            ',}])'.includes(line[token.end]!) ||
            /\s/.test(line[token.end]!))
        ) {
          return { end: token.start, spacedKey: true, commaWhitespace };
        }
        openEscaped = token;
      } else if (
        token.run === openEscaped.run &&
        token.unicode === openEscaped.unicode &&
        token.char === openEscaped.char
      ) {
        openEscaped = null;
      }
      i = token.end;
      tokenIndex += 1;
      continue;
    }
    if (openEscaped !== null) {
      i = token && token.start > i ? token.start : i + 1;
      continue;
    }
    const ch = line[i]!;
    if (inPlainQuote !== null) {
      if (isUnescapedQuote(line, i, inPlainQuote)) inPlainQuote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (isUnescapedQuote(line, i, ch) && isFieldQuoteOpener(line, i)) {
        inPlainQuote = ch;
        inKey = false;
        afterEquals = false;
      }
      i += 1;
      continue;
    }
    const escapedHeaderBoundary =
      i > start ? escapedWhitespacePrefixLenBefore(line, i) : 0;
    if (
      i > start &&
      (ch === 'c' || ch === 'C' || ch === 's' || ch === 'S') &&
      (!/[A-Za-z0-9]/.test(line[i - 1]!) || escapedHeaderBoundary > 0)
    ) {
      nextCookieHeader.lastIndex = i;
      if (nextCookieHeader.test(line)) {
        return {
          end:
            escapedHeaderBoundary > 0
              ? i - escapedHeaderBoundary
              : line[i - 1] === ','
                ? i
                : i - 1,
          spacedKey: true,
          commaWhitespace,
        };
      }
    }
    if (ch === '=') {
      if (inKey) {
        if (keyChars === 0 || keyPendingSpace) spacedKey = true;
        inKey = false;
      }
      segmentHasEquals = true;
      afterEquals = true;
      i += 1;
      continue;
    }
    if (ch === ';') {
      if (inKey && keyChars === 0) spacedKey = true;
      segmentHasEquals = false;
      afterEquals = false;
      inKey = true;
      keyChars = 0;
      keyPendingSpace = false;
      i += 1;
      continue;
    }
    if (
      ch === ',' &&
      segmentHasEquals &&
      (line[i + 1] === ' ' ||
        line[i + 1] === '\t' ||
        line[i - 1] === ' ' ||
        line[i - 1] === '\t')
    ) {
      commaWhitespace = true;
    }
    if (ch === ' ' || ch === '\t') {
      if (segmentHasEquals) {
        fieldAfter.lastIndex = i;
        const fieldMatch = fieldAfter.exec(line);
        if (fieldMatch) {
          const fieldName = fieldMatch[1]!;
          if (i < lastSemicolon || !COOKIE_TRAILING_LOG_FIELDS.has(fieldName)) {
            spacedKey = true;
            i = fieldAfter.lastIndex;
            afterEquals = true;
            segmentHasEquals = true;
            inKey = false;
            continue;
          }
          const afterFieldEquals = line[fieldAfter.lastIndex];
          if (afterFieldEquals === undefined || !/\s/.test(afterFieldEquals)) {
            return { end: i, spacedKey, commaWhitespace };
          }
          spacedKey = true;
          i = fieldAfter.lastIndex;
          afterEquals = true;
          segmentHasEquals = true;
          inKey = false;
          continue;
        }
        spacedPairAfter.lastIndex = i;
        if (spacedPairAfter.test(line)) {
          spacedKey = true;
          i = spacedPairAfter.lastIndex;
          afterEquals = true;
          segmentHasEquals = true;
          inKey = false;
          continue;
        }
        if (afterEquals) {
          spacedKey = true;
        }
      } else if (inKey && keyChars > 0) {
        fieldAfter.lastIndex = i;
        const valuelessField = fieldAfter.exec(line);
        if (
          valuelessField &&
          COOKIE_TRAILING_LOG_FIELDS.has(valuelessField[1]!)
        ) {
          const afterFieldEquals = line[fieldAfter.lastIndex];
          if (afterFieldEquals === undefined || !/\s/.test(afterFieldEquals)) {
            return { end: i, spacedKey: true, commaWhitespace };
          }
        }
        keyPendingSpace = true;
      }
      while (
        i + 1 < line.length &&
        (line[i + 1] === ' ' || line[i + 1] === '\t')
      ) {
        i += 1;
      }
      i += 1;
      continue;
    }
    afterEquals = false;
    if (inKey) {
      if (keyPendingSpace && keyChars > 0) spacedKey = true;
      keyChars += 1;
      keyPendingSpace = false;
    }
    i += 1;
  }
  return { end: line.length, spacedKey, commaWhitespace };
}

function hasCookieEscapedQuote(
  line: string,
  start: number,
  end: number,
): boolean {
  return COOKIE_ESCAPED_QUOTE_TOKEN_RE.test(line.slice(start, end));
}

function hasSpacedCookieHeaderPair(
  line: string,
  start: number,
  end: number,
): boolean {
  if (end <= start) return false;
  let sawSpace = false;
  let keyStartedAfterSpace = false;
  for (let i = start; i < end; i += 1) {
    const ch = line[i]!;
    if (ch === ' ' || ch === '\t') {
      sawSpace = true;
      continue;
    }
    if (ch === '=') {
      if (sawSpace || keyStartedAfterSpace) return true;
      const after = i + 1 < end ? line[i + 1]! : undefined;
      if (after === ' ' || after === '\t') return true;
      sawSpace = false;
      keyStartedAfterSpace = false;
      continue;
    }
    if (sawSpace) {
      keyStartedAfterSpace = true;
      sawSpace = false;
    }
  }
  return false;
}

function hasBareCookieToken(value: string, startIndex: number): boolean {
  const parts = value.trim().split(/\s+/).filter(Boolean);
  for (let i = startIndex; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (!part.includes("'") && /^[A-Za-z0-9_./+-]{2,}$/.test(part)) {
      return true;
    }
  }
  return false;
}

// A quoted Cookie field must be a `;`-separated list of non-empty
// `name=value` pairs; bare tokens or empty names fail closed over the whole
// field instead of reaching the pair regex, which can only redact the pairs it
// recognises.
function hasMalformedQuotedCookieHeaderBody(
  line: string,
  start: number,
  end: number,
): boolean {
  const content = line.slice(start, end).trim();
  if (!content) return false;
  if (content.startsWith('[REDACTED]')) {
    const rest = content.slice('[REDACTED]'.length);
    return /[;=]/.test(rest) || hasBareCookieToken(rest, 0);
  }
  if (content.startsWith(';')) return true;
  for (const segment of content.split(';')) {
    const trimmed = segment.trim();
    if (!trimmed) {
      if (segment.length > 0) return true;
      continue;
    }
    if (trimmed.startsWith('[REDACTED]')) {
      const rest = trimmed.slice('[REDACTED]'.length);
      if (rest.includes('=') || hasBareCookieToken(rest, 0)) return true;
      continue;
    }
    const equals = trimmed.indexOf('=');
    if (equals <= 0) return true;
    if (/[\s"'\\]/.test(trimmed.slice(0, equals))) return true;
    if (hasBareCookieToken(trimmed.slice(equals + 1), 1)) return true;
  }
  return false;
}

function hasSuspiciousQuotedCookieChars(
  line: string,
  start: number,
  end: number,
): boolean {
  if (end <= start) return false;
  let sawSeparator = false;
  for (let i = start; i < end; i += 1) {
    const ch = line[i]!;
    if (ch === '\t') return true;
    if (ch === ' ' || ch === ';' || ch === ',') {
      sawSeparator = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (i === start) return true;
      if (/[\s;=,]/.test(line[i - 1]!)) return true;
      if (!sawSeparator) return true;
    }
  }
  return false;
}

// A later `;` only means the unquoted Cookie value continues when it lies
// outside plain/escaped quote spans and is followed by another `name=` pair
// (e.g. `Cookie: a=foo bar=baz; session=…`); semicolons inside quoted message
// fields or plain trailing text must not swallow later log fields.
function findLastCookieContinuationSemicolon(
  line: string,
  escapedTokens: EscapedQuoteToken[],
): number {
  let inPlainQuote: string | null = null;
  let openEscaped: EscapedQuoteToken | null = null;
  let last = -1;
  let tokenIndex = 0;
  const pairAfter = /[ \t]*[!#$%&'*+\-.^_`|~0-9A-Za-z]+=/y;
  for (let i = 0; i < line.length; i += 1) {
    const token = escapedTokens[tokenIndex];
    if (token && token.start === i) {
      if (openEscaped === null) {
        openEscaped = token;
      } else if (
        token.run === openEscaped.run &&
        token.unicode === openEscaped.unicode &&
        token.char === openEscaped.char
      ) {
        openEscaped = null;
      }
      i = token.end - 1;
      tokenIndex += 1;
      continue;
    }
    if (openEscaped !== null) continue;
    const ch = line[i];
    if (inPlainQuote !== null) {
      if (isUnescapedQuote(line, i, inPlainQuote)) inPlainQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (isUnescapedQuote(line, i, ch) && isFieldQuoteOpener(line, i)) {
        inPlainQuote = ch;
      }
      continue;
    }
    if (ch === ';') {
      pairAfter.lastIndex = i + 1;
      if (pairAfter.test(line)) last = i;
    }
  }
  return last;
}

// A Cookie/Set-Cookie header value written through JSON.stringify spells its
// inner quotes as escaped tokens; the plain pair pattern would replace only
// the leading backslash and leave the value visible. Space-containing pair
// names of any word count also redact the whole header here. A quoted writer
// field bounds redaction to that field, and a direct header is bounded to its
// `;`-separated pairs so later note/status fields and the message survive;
// any unknown boundary conservatively redacts through end of line.
const COOKIE_HEADER_PREFIX_RE = new RegExp(
  `((?:(?<![A-Za-z0-9])|(?<=\\\\u002[27])|(?<=\\\\n)|(?<=\\\\r)|(?<=\\\\t))(?:set-)?cookie${AUTH_WS_OR_EMPTY_SRC}(?:\\\\*:|\\\\+u003a|\\\\+U0{6}3a|\\\\+N\\{U\\+0*3a\\}|\\\\+x3a|\\\\+0?72|%3a|\\\\+u\\{0{0,8}3a\\}|\\\\+x\\{0{0,8}3a\\}|&#0*58;?|&#x0*3a;?|&colon;?|(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*(?:(?:${AUTH_WS_TOKEN_SRC})+(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*)*(?:3a|${AUTH_WS_OR_EMPTY_SRC}(?::|\\\\+u003a|\\\\+U0{6}3a|\\\\+N\\{U\\+0*3a\\}|\\\\+x3a|\\\\+0?72|\\\\+u\\{0{0,8}3a\\}|\\\\+x\\{0{0,8}3a\\}|&#0*58;?|&#x0*3a;?|&colon;?)))${AUTH_WS_OR_EMPTY_SRC})`,
  'gi',
);

const ESCAPED_COOKIE_QUOTED_PREFIX_RE =
  /(?:set-)?cookie[ \t]*(?:[:=]|\\+u003a|\\+x3a|%3a)[ \t]*(?=\\+)/gi;

function redactEscapedQuotedCookieHeaders(line: string): string {
  if (!/(?:set-)?cookie/i.test(line) || !line.includes('\\')) return line;
  ESCAPED_COOKIE_QUOTED_PREFIX_RE.lastIndex = 0;
  let match = ESCAPED_COOKIE_QUOTED_PREFIX_RE.exec(line);
  if (!match) return line;
  const tokens = collectEscapedQuoteTokens(line);
  let out = '';
  let cursor = 0;
  let changed = false;
  while (match) {
    const valueStart = ESCAPED_COOKIE_QUOTED_PREFIX_RE.lastIndex;
    if (match.index < cursor) {
      match = ESCAPED_COOKIE_QUOTED_PREFIX_RE.exec(line);
      continue;
    }
    const tokenIndex = firstEscapedTokenAtOrAfter(tokens, valueStart);
    const open = tokens[tokenIndex];
    if (!open || open.start !== valueStart) {
      match = ESCAPED_COOKIE_QUOTED_PREFIX_RE.exec(line);
      continue;
    }
    const closeIndex = findClosingEscapedToken(tokens, tokenIndex);
    const close = closeIndex >= 0 ? tokens[closeIndex] : undefined;
    out += line.slice(cursor, match.index) + match[0] + '[REDACTED]';
    cursor = close ? close.end : line.length;
    changed = true;
    ESCAPED_COOKIE_QUOTED_PREFIX_RE.lastIndex = cursor;
    match = ESCAPED_COOKIE_QUOTED_PREFIX_RE.exec(line);
  }
  return changed ? out + line.slice(cursor) : line;
}

function redactEscapedCookieHeaders(line: string): string {
  let out = '';
  let cursor = 0;
  let unescapedQuotes: number[] | null = null;
  let fieldQuoteSpans: FieldQuoteSpan[] | null = null;
  let escapedTokens: EscapedQuoteToken[] | null = null;
  let escapedOpenSpans: EscapedOpenSpan[] | null = null;
  let hasBackslash: boolean | null = null;
  let hasQuote: boolean | null = null;
  let lastSemicolon: number | null = null;
  COOKIE_HEADER_PREFIX_RE.lastIndex = 0;
  for (
    let match = COOKIE_HEADER_PREFIX_RE.exec(line);
    match;
    match = COOKIE_HEADER_PREFIX_RE.exec(line)
  ) {
    if (match.index < cursor) continue;
    const end = match.index + match[0].length;
    hasQuote ??= line.includes('"') || line.includes("'");
    unescapedQuotes ??= hasQuote ? collectUnescapedQuotes(line) : [];
    fieldQuoteSpans ??= hasQuote
      ? collectFieldQuoteSpans(line, unescapedQuotes)
      : [];
    const quotedEnd = findQuotedFieldEnd(fieldQuoteSpans, match.index);
    let headerEnd: number;
    let spacedKey: boolean;
    let hasRawQuote = false;
    let secondHeaderInSpan = false;
    let suspiciousQuotedChars = false;
    let malformedQuotedBody = false;
    let commaWhitespace = false;
    if (quotedEnd >= 0) {
      headerEnd = quotedEnd;
      spacedKey = hasSpacedCookieHeaderPair(line, end, headerEnd);
      malformedQuotedBody = hasMalformedQuotedCookieHeaderBody(
        line,
        end,
        headerEnd,
      );
      suspiciousQuotedChars = hasSuspiciousQuotedCookieChars(
        line,
        end,
        headerEnd,
      );
      secondHeaderInSpan =
        /(?:set-)?cookie\s*(?:\\*:|\\+u003a|\\+U0{6}3a|\\+N\{U\+0*3a\}|\\+x3a|\\+0?72|%3a|\\+u\{0{0,8}3a\}|\\+x\{0{0,8}3a\}|&#0*58;?|&#x0*3a;?|&colon;?|(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\+u0025|\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\+u0025|\\+x25)*(?:3a|\s*:|\\+u003a|\\+x3a|\\+0?72|&#0*58;?|&#x0*3a;?|&colon;?))/i.test(
          line.slice(end, headerEnd),
        );
    } else {
      hasBackslash ??= line.includes('\\');
      escapedTokens ??= hasBackslash ? collectEscapedQuoteTokens(line) : [];
      escapedOpenSpans ??= hasBackslash
        ? collectEscapedOpenSpans(escapedTokens)
        : [];
      lastSemicolon ??= findLastCookieContinuationSemicolon(
        line,
        escapedTokens,
      );
      const enclosingEscaped =
        escapedOpenSpans.length > 0
          ? enclosingEscapedQuoteInSpans(escapedOpenSpans, match.index)
          : null;
      const direct = findUnquotedCookieHeaderEnd(
        line,
        end,
        escapedTokens,
        lastSemicolon,
        enclosingEscaped,
      );
      headerEnd = direct.end;
      spacedKey = direct.spacedKey;
      commaWhitespace = direct.commaWhitespace;
      const rawValue = line.slice(end, headerEnd);
      hasRawQuote = rawValue.includes('"') || rawValue.includes("'");
    }
    hasBackslash ??= line.includes('\\');
    const endsWithEquals = quotedEnd >= 0 && line[headerEnd - 1] === '=';
    const shouldRedact =
      secondHeaderInSpan ||
      spacedKey ||
      malformedQuotedBody ||
      suspiciousQuotedChars ||
      hasRawQuote ||
      endsWithEquals ||
      commaWhitespace ||
      (hasBackslash && hasCookieEscapedQuote(line, end, headerEnd));
    if (!shouldRedact) {
      if (quotedEnd >= 0) {
        const gluedEnd = gluedChunkEnd(line, quotedEnd + 1);
        if (gluedEnd >= 0) {
          out += line.slice(cursor, quotedEnd + 1) + '[REDACTED]';
          cursor = gluedEnd;
          COOKIE_HEADER_PREFIX_RE.lastIndex = cursor;
          continue;
        }
      }
      COOKIE_HEADER_PREFIX_RE.lastIndex = headerEnd;
      continue;
    }
    out += line.slice(cursor, end) + '[REDACTED]';
    cursor = headerEnd;
    if (quotedEnd >= 0) {
      const gluedEnd = gluedChunkEnd(line, quotedEnd + 1);
      if (gluedEnd >= 0) {
        out += line.slice(cursor, quotedEnd + 1) + '[REDACTED]';
        cursor = gluedEnd;
      }
    }
    COOKIE_HEADER_PREFIX_RE.lastIndex = cursor;
  }
  return out ? out + line.slice(cursor) : line;
}

// A non-delimiter chunk glued right after an enclosing quoted field's closing
// quote is ambiguous: the closing quote may be data inside the credential and
// the glued chunk its continuation. Return the chunk's end to fail closed.
function gluedChunkEnd(line: string, start: number): number {
  if (start >= line.length || /[\s,;}\])]/.test(line[start]!)) return -1;
  let end = start;
  while (end < line.length && !/\s/.test(line[end]!)) end += 1;
  return end;
}

const AUTH_HEADER_QUOTED_EXTRA_PREFIX_RE = new RegExp(
  `(?:proxy-)?authorization(\\\\*["']|\\\\+u002[27])?${AUTH_WS_OR_EMPTY_SRC}(?:\\\\*[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|%3[ad]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?|(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*(?:(?:${AUTH_WS_TOKEN_SRC})+(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*)*(?:3[ad]|${AUTH_WS_OR_EMPTY_SRC}(?:[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?)))${AUTH_WS_OR_EMPTY_SRC}(?:(?:Bearer|Basic|Token|Digest)${AUTH_SCHEME_SEP_SRC})?`,
  'i',
);

// Diagnostic fields stay readable on a log line that also carries an
// authorization header; only credential-looking quoted values redact.
const PRESERVED_QUOTED_FIELD_KEY_RE =
  /^(?:message|msg|note|error|errorMessage|error_message|reason|detail|details|status|statusCode|code|host|method|url|stack|user|username|userName|userId|user_id|sessionId|requestId|route|operation|component|action|result|level|event|tag|kind|name|file|line|duration|durationMs|count)$/i;

// A JSON diagnostic field key (`"note":`, `\"note\":`) is structural text, not
// a credential; keep the key (and, for plain JSON objects, its preserved
// plain-quoted sibling value) readable after an authorization mention.
function jsonFieldKeyEnd(
  line: string,
  index: number,
  scanStart: number,
): number {
  if (index < scanStart) return -1;
  let k = index - 1;
  while (k >= 0 && (line[k] === ' ' || line[k] === '\t')) k -= 1;
  if (k < 0 || !'{[,'.includes(line[k]!)) return -1;
  const ch = line[index]!;
  let j = index + 1;
  while (j < line.length && /[A-Za-z0-9_.-]/.test(line[j]!)) j += 1;
  if (j === index + 1 || line[j] !== ch) return -1;
  let c = j + 1;
  while (c < line.length && (line[c] === ' ' || line[c] === '\t')) c += 1;
  if (line[c] !== ':') return -1;
  return PRESERVED_QUOTED_FIELD_KEY_RE.test(line.slice(index + 1, j))
    ? j + 1
    : -1;
}

function jsonPreservedValueEnd(
  line: string,
  index: number,
  scanStart: number,
): number {
  if (index < scanStart) return -1;
  let c = index - 1;
  while (c >= 0 && (line[c] === ' ' || line[c] === '\t')) c -= 1;
  if (c < 0 || line[c] !== ':') return -1;
  let q = c - 1;
  while (q >= 0 && (line[q] === ' ' || line[q] === '\t')) q -= 1;
  if (q < scanStart) return -1;
  const kq = line[q]!;
  if (kq !== '"' && kq !== "'") return -1;
  let open = q - 1;
  while (open >= scanStart && line[open] !== kq) open -= 1;
  if (open < scanStart || open + 1 >= q) return -1;
  let k = open - 1;
  while (k >= 0 && (line[k] === ' ' || line[k] === '\t')) k -= 1;
  if (k < 0 || line[k] !== ',') return -1;
  if (!PRESERVED_QUOTED_FIELD_KEY_RE.test(line.slice(open + 1, q))) return -1;
  const ch = line[index]!;
  let j = index + 1;
  while (j < line.length) {
    if (line[j] === '\\') {
      j += 2;
      continue;
    }
    if (line[j] === ch) return j + 1;
    j += 1;
  }
  return -1;
}

function isPreservedDiagnosticField(
  line: string,
  quoteIndex: number,
  scanStart: number,
): boolean {
  let sep = quoteIndex - 1;
  while (sep >= 0 && (line[sep] === ' ' || line[sep] === '\t')) sep -= 1;
  if (sep < 0 || (line[sep] !== '=' && line[sep] !== ':')) return false;
  let keyEnd = sep - 1;
  while (keyEnd >= 0 && (line[keyEnd] === ' ' || line[keyEnd] === '\t')) {
    keyEnd -= 1;
  }
  let k = keyEnd;
  while (k >= 0 && /[A-Za-z0-9_.-]/.test(line[k]!)) k -= 1;
  const keyStart = k + 1;
  // A field name sitting in the credential slot right after the auth scheme
  // (`authorization: Basic message="…"`) is not a trailing diagnostic field.
  if (keyStart <= scanStart || keyEnd < keyStart) return false;
  return PRESERVED_QUOTED_FIELD_KEY_RE.test(line.slice(keyStart, keyEnd + 1));
}

// Only punctuation that precedes a quoted field value starts a field quote;
// prose apostrophes (`don't`, `it's`) must not flip quote parity.
function isFieldQuoteOpener(line: string, index: number): boolean {
  let i = index - 1;
  while (i >= 0 && (line[i] === ' ' || line[i] === '\t')) i -= 1;
  return i < 0 || '=:([{,'.includes(line[i]!);
}

// The unescaped plain-quote char enclosing `position`, or null when outside.
// A log message that merely mentions `authorization:` inside a quoted field
// must not have its closing quote treated as a credential opener, or the
// field's tail and trailing log fields get swallowed.
function enclosingPlainQuote(line: string, position: number): string | null {
  let inQuote: string | null = null;
  let i = 0;
  while (i < position) {
    const ch = line[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (inQuote !== null) {
      if (ch === inQuote) inQuote = null;
    } else if ((ch === '"' || ch === "'") && isFieldQuoteOpener(line, i)) {
      inQuote = ch;
    }
    i += 1;
  }
  return inQuote;
}

function enclosingEscapedQuoteFromTokens(
  tokens: EscapedQuoteToken[],
  position: number,
): { run: number; unicode: boolean; char: string } | null {
  let open: EscapedQuoteToken | null = null;
  for (const token of tokens) {
    if (token.start >= position) break;
    if (open === null) {
      open = token;
    } else if (
      open.run === token.run &&
      open.unicode === token.unicode &&
      open.char === token.char
    ) {
      open = null;
    }
  }
  return open
    ? { run: open.run, unicode: open.unicode, char: open.char }
    : null;
}

interface EscapedOpenSpan {
  start: number;
  end: number;
  run: number;
  unicode: boolean;
  char: string;
}

function collectEscapedOpenSpans(
  tokens: EscapedQuoteToken[],
): EscapedOpenSpan[] {
  const spans: EscapedOpenSpan[] = [];
  let open: EscapedQuoteToken | null = null;
  for (const token of tokens) {
    if (open === null) {
      open = token;
    } else if (
      open.run === token.run &&
      open.unicode === token.unicode &&
      open.char === token.char
    ) {
      spans.push({
        start: open.start,
        end: token.start,
        run: open.run,
        unicode: open.unicode,
        char: open.char,
      });
      open = null;
    }
  }
  if (open !== null) {
    spans.push({
      start: open.start,
      end: Number.POSITIVE_INFINITY,
      run: open.run,
      unicode: open.unicode,
      char: open.char,
    });
  }
  return spans;
}

function enclosingEscapedSpanInSpans(
  spans: EscapedOpenSpan[],
  position: number,
): EscapedOpenSpan | null {
  let lo = 0;
  let hi = spans.length - 1;
  let candidate: EscapedOpenSpan | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid]!.start < position) {
      candidate = spans[mid]!;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return candidate !== null && position <= candidate.end ? candidate : null;
}

function enclosingEscapedQuoteInSpans(
  spans: EscapedOpenSpan[],
  position: number,
): { run: number; unicode: boolean; char: string } | null {
  const span = enclosingEscapedSpanInSpans(spans, position);
  return span
    ? { run: span.run, unicode: span.unicode, char: span.char }
    : null;
}

function enclosingEscapedQuote(
  line: string,
  position: number,
): { run: number; unicode: boolean; char: string } | null {
  return enclosingEscapedQuoteFromTokens(
    collectEscapedQuoteTokens(line),
    position,
  );
}

function isEscapedCredentialSlot(
  line: string,
  segmentStart: number,
  tokenStart: number,
): boolean {
  let i = tokenStart - 1;
  while (i >= segmentStart && (line[i] === ' ' || line[i] === '\t')) {
    i -= 1;
  }
  for (;;) {
    if (i < segmentStart + 1 || !'tnrf'.includes(line[i]!)) break;
    let backslashes = 0;
    let j = i - 1;
    while (j >= segmentStart && line[j] === '\\') {
      j -= 1;
      backslashes += 1;
    }
    if (backslashes < 1) break;
    i = j;
    while (i >= segmentStart && (line[i] === ' ' || line[i] === '\t')) {
      i -= 1;
    }
  }
  let tokenEnd = i + 1;
  for (;;) {
    while (i >= segmentStart && line[i] !== ' ' && line[i] !== '\t') i -= 1;
    const start = i + 1;
    if (start >= tokenEnd) return false;
    const token = line.slice(start, tokenEnd);
    if (/(?:Bearer|Basic|Token|Digest)$/i.test(token)) return true;
    if (i < segmentStart) return false;
    let spaces = 0;
    while (i >= segmentStart && (line[i] === ' ' || line[i] === '\t')) {
      i -= 1;
      spaces += 1;
    }
    if (spaces === 0 || i < segmentStart) return false;
    tokenEnd = i + 1;
  }
}

function redactAuthEscapedJsonSiblingValues(line: string): string {
  if (!/(?:proxy-)?authorization/i.test(line)) return line;
  const tokens = collectEscapedQuoteTokens(line);
  if (tokens.length < 2) return line;
  const kindOf = (token: EscapedQuoteToken): string =>
    `${token.run}|${token.unicode ? 'u' : 's'}|${token.char}`;
  const pairs = new Map<number, number>();
  const openByKind = new Map<string, number>();
  for (let index = 0; index < tokens.length; index += 1) {
    const kind = kindOf(tokens[index]!);
    const openIndex = openByKind.get(kind);
    if (openIndex !== undefined) {
      pairs.set(openIndex, index);
      openByKind.delete(kind);
    } else {
      openByKind.set(kind, index);
    }
  }
  let out = '';
  let cursor = 0;
  let changed = false;
  let index = 0;
  while (index < tokens.length) {
    const keyOpen = tokens[index]!;
    let p = keyOpen.start - 1;
    while (p >= 0 && (line[p] === ' ' || line[p] === '\t')) p -= 1;
    const prev = p >= 0 ? line[p]! : '';
    if (prev !== '{' && prev !== ',') {
      index += 1;
      continue;
    }
    const keyCloseIndex = pairs.get(index);
    if (keyCloseIndex === undefined) break;
    const keyClose = tokens[keyCloseIndex]!;
    let colon = keyClose.end;
    while (
      colon < line.length &&
      (line[colon] === ' ' || line[colon] === '\t')
    ) {
      colon += 1;
    }
    if (line[colon] !== ':') {
      index = keyCloseIndex + 1;
      continue;
    }
    const key = line.slice(keyOpen.end, keyClose.start).replace(/\\+$/, '');
    if (!key || key.includes(':') || key.includes('\\')) {
      index = keyCloseIndex + 1;
      continue;
    }
    let valueStart = colon + 1;
    while (
      valueStart < line.length &&
      (line[valueStart] === ' ' || line[valueStart] === '\t')
    ) {
      valueStart += 1;
    }
    const valueOpenIndex = firstEscapedTokenAtOrAfter(tokens, valueStart);
    const valueOpen = tokens[valueOpenIndex];
    if (!valueOpen || valueOpen.start !== valueStart) {
      index = keyCloseIndex + 1;
      continue;
    }
    const valueCloseIndex = pairs.get(valueOpenIndex);
    if (valueCloseIndex === undefined) {
      index = valueOpenIndex + 1;
      continue;
    }
    const valueClose = tokens[valueCloseIndex]!;
    if (!PRESERVED_QUOTED_FIELD_KEY_RE.test(key)) {
      const content = line.slice(valueOpen.end, valueClose.start);
      const authSchemePrefixed =
        /^\s*(?:Bearer|Basic|Token|Digest|OAuth|Negotiate|AWS4-HMAC-SHA256|SCRAM-SHA-256)\b/i.test(
          content,
        );
      if (content !== '[REDACTED]' && !authSchemePrefixed) {
        out += line.slice(cursor, valueOpen.end) + '[REDACTED]';
        cursor = valueClose.start;
        changed = true;
      }
    }
    index = valueCloseIndex + 1;
  }
  return changed ? out + line.slice(cursor) : line;
}

function redactAuthorizationQuotedValues(line: string): string {
  const prefix = AUTH_HEADER_QUOTED_EXTRA_PREFIX_RE.exec(line);
  if (!prefix || prefix.index === undefined) return line;
  const scanStart = prefix.index + prefix[0].length;
  // A quoted JSON key (`"authorization":`, `\"authorization\":`) ends at the
  // matched quote; the enclosing plain field (if any) is recomputed from the
  // value start, and an escaped key has already closed its key string, so
  // sibling pairing starts on the key's escaped-quoted value.
  const quotedKey = prefix[1] ?? '';
  let i = scanStart;
  // When the prefix sits inside a quoted log field, the next unescaped quote
  // of that kind closes the field rather than opening a credential; copy it
  // (and any literal inner quotes) verbatim, then resume normal redaction so
  // a real header later on the same line is still processed.
  let pendingClose = enclosingPlainQuote(line, scanStart);
  let pendingCloseEscaped = quotedKey
    ? null
    : enclosingEscapedQuote(line, prefix.index);
  let escapedFieldClosed = quotedKey.includes('\\');
  let siblingString: {
    run: number;
    unicode: boolean;
    char: string;
  } | null = null;
  let lastEscapedTokenEnd = scanStart;
  const pendingTailMemo = new Map<number, boolean>();
  const completeTailMemo = new Map<number, boolean>();
  const pendingContainerEnds = new Map<number, number>();
  const pendingCloserRunEnds = new Map<number, number>();
  // Output is assembled from chunks: closing an escaped span truncates the
  // chunk array instead of rebuilding the accumulated string, so a line with
  // many escaped credentials stays linear rather than quadratic.
  const chunks: string[] = [line.slice(0, i)];
  let changed = false;
  let openEscaped: {
    run: number;
    unicode: boolean;
    char: string;
  } | null = null;
  let escapedStart = -1;
  let escapedRawStart = -1;
  let escapedOpener = '';
  let preserveEscaped = false;
  while (i < line.length) {
    if (openEscaped !== null) {
      while (i < line.length && line[i] !== '\\') i += 1;
      if (i >= line.length) break;
    }
    const ch = line[i]!;
    if (ch === '\\') {
      let j = i;
      while (j < line.length && line[j] === '\\') j += 1;
      const run = j - i;
      let unicode = false;
      let quoteChar = '';
      if (j < line.length && (line[j] === '"' || line[j] === "'")) {
        quoteChar = line[j]!;
        j += 1;
      } else {
        const escapeMatch =
          /^(?:u002[27]|x2[27]|u\{0*2[27]\}|x\{0*2[27]\})/i.exec(
            line.slice(j, j + 16),
          );
        if (escapeMatch) {
          unicode = true;
          quoteChar = /22\}?$/.test(escapeMatch[0]) ? '"' : "'";
          j += escapeMatch[0].length;
        }
      }
      const syn = line.slice(i, j);
      if (!quoteChar) {
        chunks.push(syn);
        i = j;
        continue;
      }
      const previousTokenEnd = lastEscapedTokenEnd;
      lastEscapedTokenEnd = j;
      if (escapedFieldClosed && openEscaped === null) {
        if (siblingString === null) {
          if (!isEscapedCredentialSlot(line, previousTokenEnd, i)) {
            siblingString = { run, unicode, char: quoteChar };
            chunks.push(syn);
            i = j;
            continue;
          }
        }
        if (siblingString !== null) {
          const sameKind =
            siblingString.run === run &&
            siblingString.unicode === unicode &&
            siblingString.char === quoteChar;
          if (sameKind) {
            const next = line[j];
            const structural =
              next === undefined ||
              next === '}' ||
              next === ']' ||
              next === ',' ||
              next === ':' ||
              next === ' ' ||
              next === '\t';
            if (structural) {
              siblingString = null;
              chunks.push(syn);
              i = j;
              continue;
            }
          }
        }
      }
      if (
        escapedFieldClosed &&
        openEscaped === null &&
        !isEscapedCredentialSlot(line, previousTokenEnd, i)
      ) {
        chunks.push(syn);
        i = j;
        continue;
      }
      if (
        pendingCloseEscaped !== null &&
        openEscaped === null &&
        pendingCloseEscaped.run === run &&
        pendingCloseEscaped.unicode === unicode &&
        pendingCloseEscaped.char === quoteChar
      ) {
        pendingCloseEscaped = null;
        escapedFieldClosed = true;
        chunks.push(syn);
        i = j;
        const gluedEnd = gluedChunkEnd(line, i);
        if (gluedEnd >= 0) {
          chunks.push('[REDACTED]');
          i = gluedEnd;
          changed = true;
        }
        continue;
      }
      if (openEscaped === null) {
        escapedStart = chunks.length;
        escapedRawStart = i;
        escapedOpener = syn;
        preserveEscaped = isPreservedDiagnosticField(line, i, scanStart);
        chunks.push(syn);
        openEscaped = { run, unicode, char: quoteChar };
      } else if (
        openEscaped.run === run &&
        openEscaped.unicode === unicode &&
        openEscaped.char === quoteChar
      ) {
        chunks.length = escapedStart;
        if (preserveEscaped) {
          chunks.push(line.slice(escapedRawStart, j));
        } else {
          chunks.push(escapedOpener, '[REDACTED]', syn);
          changed = true;
        }
        openEscaped = null;
      } else {
        chunks.push(syn);
      }
      i = j;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (pendingClose !== null && ch === pendingClose) {
        if (
          !isSafeStructuredTail(
            line,
            i + 1,
            pendingTailMemo,
            pendingContainerEnds,
            pendingCloserRunEnds,
          )
        ) {
          let ambiguousClose = -1;
          if (i + 1 < line.length && !/\s/.test(line[i + 1]!)) {
            for (let p = i + 1; p < line.length; p += 1) {
              if (line[p] === '\\') {
                p += 1;
                continue;
              }
              if (
                line[p] === pendingClose &&
                isSafeStructuredTail(
                  line,
                  p + 1,
                  pendingTailMemo,
                  pendingContainerEnds,
                  pendingCloserRunEnds,
                ) &&
                isCompleteStructuredTail(line, p + 1, completeTailMemo)
              ) {
                ambiguousClose = p;
                break;
              }
            }
          }
          if (ambiguousClose >= 0) {
            chunks.length = 1;
            chunks.push('[REDACTED]');
            changed = true;
            chunks.push(pendingClose);
            i = ambiguousClose + 1;
            pendingClose = null;
            continue;
          }
          if (isFieldQuoteOpener(line, i)) {
            chunks.length = 1;
            chunks.push('[REDACTED]');
            changed = true;
            i = line.length;
            pendingClose = null;
            continue;
          }
        }
        pendingClose = null;
        chunks.push(ch);
        i += 1;
        // A chunk glued right after the enclosing field's closing quote (no
        // delimiter) is ambiguous: under a nested-quote parse the glued chunk
        // is quoted data. Fail closed over the glued chunk.
        const gluedEnd = gluedChunkEnd(line, i);
        if (gluedEnd >= 0) {
          chunks.push('[REDACTED]');
          i = gluedEnd;
          changed = true;
        }
        continue;
      }
      const jsonKeyEnd = jsonFieldKeyEnd(line, i, scanStart);
      if (jsonKeyEnd >= 0) {
        chunks.push(line.slice(i, jsonKeyEnd));
        i = jsonKeyEnd;
        continue;
      }
      const jsonValueEnd = jsonPreservedValueEnd(line, i, scanStart);
      if (jsonValueEnd >= 0) {
        chunks.push(line.slice(i, jsonValueEnd));
        i = jsonValueEnd;
        continue;
      }
      if (isPreservedDiagnosticField(line, i, scanStart)) {
        let j = i + 1;
        let closed = false;
        while (j < line.length) {
          if (line[j] === '\\') {
            j += 2;
            continue;
          }
          if (line[j] === ch) {
            j += 1;
            closed = true;
            break;
          }
          j += 1;
        }
        if (closed) {
          chunks.push(line.slice(i, j));
          i = j;
          continue;
        }
      }
      let j = i + 1;
      let closedOpposite = false;
      while (j < line.length) {
        if (line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j += 1;
          closedOpposite = true;
          break;
        }
        j += 1;
      }
      if (!closedOpposite && pendingClose !== null) {
        // An unpaired opposite-kind quote inside the enclosing field (e.g. an
        // apostrophe in prose) redacts only to that field's closing quote so
        // trailing log fields survive; with no closing quote it fails closed
        // through end of line.
        let k = i + 1;
        while (k < line.length) {
          if (line[k] === '\\') {
            k += 2;
            continue;
          }
          if (line[k] === pendingClose) {
            j = k;
            break;
          }
          k += 1;
        }
      }
      chunks.push('"[REDACTED]"');
      i = j;
      changed = true;
      continue;
    }
    const tokStart = i;
    while (
      i < line.length &&
      line[i] !== '"' &&
      line[i] !== "'" &&
      line[i] !== '\\'
    ) {
      i += 1;
    }
    chunks.push(line.slice(tokStart, i));
  }
  if (openEscaped !== null) {
    chunks.length = escapedStart;
    chunks.push(escapedOpener, '[REDACTED]');
    changed = true;
  }
  return changed ? chunks.join('') : line;
}

interface PlainQuoteSpan {
  open: number;
  close: number;
}

interface TailScanContext {
  line: string;
  nextWhitespace: Int32Array | null;
  safeTailMemo: Map<number, boolean>;
}

let activeTailScanContext: TailScanContext | null = null;

function resetTailScanContext(line: string): void {
  activeTailScanContext = {
    line,
    nextWhitespace: null,
    safeTailMemo: new Map(),
  };
}

function nextWhitespaceIndex(line: string, index: number): number {
  if (index >= line.length) return line.length;
  if (activeTailScanContext === null || activeTailScanContext.line !== line) {
    resetTailScanContext(line);
  }
  const context = activeTailScanContext!;
  if (context.nextWhitespace === null) {
    const next = new Int32Array(line.length + 1);
    let nextWs = line.length;
    for (let i = line.length - 1; i >= 0; i -= 1) {
      if (/\s/.test(line[i]!)) nextWs = i;
      next[i] = nextWs;
    }
    next[line.length] = line.length;
    context.nextWhitespace = next;
  }
  return context.nextWhitespace[index]!;
}

function isSafeFieldTail(
  line: string,
  index: number,
  memo?: Map<number, boolean>,
): boolean {
  if (activeTailScanContext === null || activeTailScanContext.line !== line) {
    resetTailScanContext(line);
  }
  const effectiveMemo = memo ?? activeTailScanContext!.safeTailMemo;
  let i = index;
  const visited: number[] = [];
  let result = true;
  for (;;) {
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
    if (effectiveMemo.has(i)) {
      result = effectiveMemo.get(i)!;
      break;
    }
    if (i >= line.length) {
      result = true;
      visited.push(i);
      break;
    }
    visited.push(i);
    if (!/[A-Za-z_]/.test(line[i]!)) {
      result = false;
      break;
    }
    i += 1;
    while (i < line.length && /[A-Za-z0-9_.-]/.test(line[i]!)) i += 1;
    if (line[i] !== '=') {
      result = false;
      break;
    }
    i += 1;
    if (i < line.length && (line[i] === '"' || line[i] === "'")) {
      const quote = line[i]!;
      i += 1;
      let closed = false;
      while (i < line.length) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === quote) {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        result = false;
        break;
      }
    } else {
      const valueStart = i;
      i = nextWhitespaceIndex(line, i);
      if (i === valueStart) {
        result = false;
        break;
      }
    }
  }
  for (const position of visited) effectiveMemo.set(position, result);
  return result;
}

function skipStructuredValue(
  line: string,
  index: number,
  containerEnds?: Map<number, number>,
): number {
  if (index >= line.length) return -1;
  const ch = line[index]!;
  if (ch === '"' || ch === "'") {
    let i = index + 1;
    while (i < line.length) {
      if (line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line[i] === ch) return i + 1;
      i += 1;
    }
    return -1;
  }
  if (ch === '{' || ch === '[') {
    const cached = containerEnds?.get(index);
    if (cached !== undefined) return cached;
    const stack: Array<{ expected: string; start: number }> = [];
    let i = index;
    while (i < line.length) {
      const c = line[i]!;
      if (c === '"' || c === "'") {
        const quote = c;
        i += 1;
        let closed = false;
        while (i < line.length) {
          if (line[i] === '\\') {
            i += 2;
            continue;
          }
          if (line[i] === quote) {
            i += 1;
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) {
          if (containerEnds) {
            for (const entry of stack) containerEnds.set(entry.start, -1);
          }
          return -1;
        }
        continue;
      }
      if (c === '{' || c === '[') {
        stack.push({ expected: c === '{' ? '}' : ']', start: i });
        i += 1;
        continue;
      }
      if (c === '}' || c === ']') {
        const top = stack.pop();
        if (!top || top.expected !== c) {
          if (containerEnds) {
            if (top) containerEnds.set(top.start, -1);
            for (const entry of stack) containerEnds.set(entry.start, -1);
          }
          return -1;
        }
        i += 1;
        containerEnds?.set(top.start, i);
        if (stack.length === 0) return i;
        continue;
      }
      i += 1;
    }
    if (containerEnds) {
      for (const entry of stack) containerEnds.set(entry.start, -1);
    }
    return -1;
  }
  let i = index;
  while (
    i < line.length &&
    !/\s/.test(line[i]!) &&
    line[i] !== ',' &&
    line[i] !== '}' &&
    line[i] !== ']' &&
    line[i] !== ')'
  ) {
    if (line[i] === '"' || line[i] === "'") return -1;
    i += 1;
  }
  return i > index ? i : -1;
}

function parseStructuredField(
  line: string,
  index: number,
  containerEnds?: Map<number, number>,
): number {
  let i = index;
  const ch = line[i];
  if (ch === '"' || ch === "'") {
    const quote = ch;
    let j = i + 1;
    while (j < line.length) {
      if (line[j] === '\\') {
        j += 2;
        continue;
      }
      if (line[j] === quote) break;
      j += 1;
    }
    if (j >= line.length) return -1;
    const key = line.slice(i + 1, j);
    if (!/^[A-Za-z_][A-Za-z0-9_. -]*$/.test(key)) return -1;
    i = j + 1;
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
    if (line[i] !== ':' && line[i] !== '=') return -1;
    i += 1;
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
    return skipStructuredValue(line, i, containerEnds);
  }
  if (!/[A-Za-z_]/.test(ch ?? '')) return -1;
  i += 1;
  while (i < line.length && /[A-Za-z0-9_.-]/.test(line[i]!)) i += 1;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  if (line[i] !== '=' && line[i] !== ':') return -1;
  i += 1;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  return skipStructuredValue(line, i, containerEnds);
}

function structuredJsonScalarEnd(line: string, index: number): number {
  const ch = line[index];
  if (ch === undefined) return -1;
  let i = index;
  if (ch === '"' || ch === "'") {
    i += 1;
    let closed = false;
    while (i < line.length) {
      if (line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line[i] === ch) {
        i += 1;
        closed = true;
        break;
      }
      i += 1;
    }
    if (!closed) return -1;
  } else if (ch === '-' || (ch >= '0' && ch <= '9')) {
    if (ch === '-') i += 1;
    const intStart = i;
    while (i < line.length && line[i]! >= '0' && line[i]! <= '9') i += 1;
    if (i === intStart) return -1;
    if (line[i] === '.') {
      i += 1;
      const fracStart = i;
      while (i < line.length && line[i]! >= '0' && line[i]! <= '9') i += 1;
      if (i === fracStart) return -1;
    }
    if (line[i] === 'e' || line[i] === 'E') {
      i += 1;
      if (line[i] === '+' || line[i] === '-') i += 1;
      const expStart = i;
      while (i < line.length && line[i]! >= '0' && line[i]! <= '9') i += 1;
      if (i === expStart) return -1;
    }
  } else if (line.startsWith('true', index) || line.startsWith('null', index)) {
    i = index + 4;
  } else if (line.startsWith('false', index)) {
    i = index + 5;
  } else {
    return -1;
  }
  const next = line[i];
  if (
    next === undefined ||
    next === ' ' ||
    next === '\t' ||
    next === ',' ||
    next === '}' ||
    next === ']' ||
    next === ')' ||
    next === ';'
  ) {
    return i;
  }
  return -1;
}

function isStructuredJsonScalarEnd(line: string, index: number): boolean {
  return structuredJsonScalarEnd(line, index) >= 0;
}

// A structured tail after an unquoted sensitive value begins with a well-formed
// JSON `"key": value` or bare `key=value` field (optionally after closing
// braces/brackets/parens). Anything else (bare prose such as `SECRET`) stays
// inside the redaction, so symbols like `, ; & } ] " '` cannot cut a secret
// mid-value while JSON siblings such as `"code":401` stay readable.
function isSafeStructuredTail(
  line: string,
  index: number,
  memo: Map<number, boolean>,
  containerEnds?: Map<number, number>,
  closerRunEnds?: Map<number, number>,
): boolean {
  const cached = memo.get(index);
  if (cached !== undefined) return cached;
  let i = index;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  if (line[i] === ',') {
    i += 1;
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  }
  let sawCloserComma = false;
  let closerRunStart = -1;
  let closerRunEnd = -1;
  if (line[i] === '}' || line[i] === ']' || line[i] === ')') {
    let runEnd = closerRunEnds?.get(i);
    if (runEnd === undefined) {
      runEnd = i;
      while (runEnd < line.length && '}])'.includes(line[runEnd]!)) {
        runEnd += 1;
      }
      if (closerRunEnds) {
        for (let p = i; p < runEnd; p += 1) closerRunEnds.set(p, runEnd);
      }
    }
    closerRunStart = i;
    closerRunEnd = runEnd;
    i = runEnd;
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
    if (line[i] === ',') {
      sawCloserComma = true;
      i += 1;
      while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
    }
  }
  let result: boolean;
  if (i >= line.length) {
    result = true;
  } else if (line[i] === '{' || line[i] === '[') {
    let j = i;
    while (j < line.length) {
      const ch = line[j]!;
      if (ch === '{' || ch === '[' || ch === ' ' || ch === '\t') {
        j += 1;
        continue;
      }
      break;
    }
    result =
      j < line.length &&
      ('}])'.includes(line[j]!) ||
        parseStructuredField(line, j, containerEnds) >= 0 ||
        isStructuredJsonScalarEnd(line, j));
  } else if (sawCloserComma && isStructuredJsonScalarEnd(line, i)) {
    result = true;
  } else {
    result = parseStructuredField(line, i, containerEnds) >= 0;
  }
  memo.set(index, result);
  if (closerRunStart >= 0) {
    for (let p = closerRunStart; p < closerRunEnd; p += 1) {
      memo.set(p, result);
    }
  }
  return result;
}

const DIAGNOSTIC_TAIL_KEY_RE =
  /^(?:message|msg|note|noteKept|error|errorMessage|error_message|reason|detail|details|status|statusCode|code|host|method|url|stack|user|username|userName|userId|user_id|sessionId|requestId|route|operation|component|action|result|level|event|tag|kind|name|file|line|duration|durationMs|count|marker|state|runId|pid|port|query|workspace|ts|timestamp)$/i;

// A closing quote only bounds the redaction when everything after it is a
// complete diagnostic `key=value` / `"key": value` tail to end of line; a
// single `key=value` followed by prose or a credential field such as
// `oauth_signature=...` is not an outside-field diagnostic tail.
function isCompleteStructuredTail(
  line: string,
  index: number,
  memo?: Map<number, boolean>,
): boolean {
  let i = index;
  let allowScalar = false;
  const visited: number[] = [];
  const finish = (result: boolean): boolean => {
    if (memo) {
      for (const position of visited) memo.set(position, result);
    }
    return result;
  };
  const hasValidBoundary = (end: number): boolean => {
    if (end < 0) return false;
    if (end >= line.length) return true;
    const next = line[end]!;
    return (
      next === ' ' ||
      next === '\t' ||
      next === ',' ||
      next === '}' ||
      next === ']' ||
      next === ')'
    );
  };
  while (i < line.length) {
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
    if (i >= line.length) return finish(true);
    if (allowScalar) {
      const scalarEnd = structuredJsonScalarEnd(line, i);
      allowScalar = false;
      if (scalarEnd < 0) return finish(false);
      i = scalarEnd;
      continue;
    }
    const cached = memo?.get(i);
    if (cached !== undefined) return finish(cached);
    visited.push(i);
    const ch = line[i]!;
    if (ch === ',') {
      i += 1;
      allowScalar = false;
      continue;
    }
    if (ch === '}' || ch === ']' || ch === ')') {
      while (i < line.length && '}])'.includes(line[i]!)) i += 1;
      const next = line[i];
      if (next === undefined) return finish(true);
      if (next === ',') {
        i += 1;
        allowScalar = true;
        continue;
      }
      if (next === ' ' || next === '\t') {
        allowScalar = false;
        continue;
      }
      return finish(false);
    }
    if (ch === '{' || ch === '[') {
      const containerEnd = skipStructuredValue(line, i);
      if (!hasValidBoundary(containerEnd)) return finish(false);
      i = containerEnd;
      continue;
    }
    let keyEnd = i;
    if (ch === '"' || ch === "'") {
      keyEnd += 1;
      while (keyEnd < line.length) {
        if (line[keyEnd] === '\\') {
          keyEnd += 2;
          continue;
        }
        if (line[keyEnd] === ch) break;
        keyEnd += 1;
      }
      if (keyEnd >= line.length) return finish(false);
    } else {
      while (keyEnd < line.length && /[A-Za-z0-9_.-]/.test(line[keyEnd]!)) {
        keyEnd += 1;
      }
    }
    const key = line.slice(ch === '"' || ch === "'" ? i + 1 : i, keyEnd);
    if (!DIAGNOSTIC_TAIL_KEY_RE.test(key)) return finish(false);
    const fieldEnd = parseStructuredField(line, i);
    if (!hasValidBoundary(fieldEnd)) return finish(false);
    i = fieldEnd;
  }
  return finish(true);
}

function isSafeTailBoundary(
  line: string,
  index: number,
  memo: Map<number, boolean>,
  containerEnds?: Map<number, number>,
  closerRunEnds?: Map<number, number>,
): boolean {
  const ch = line[index];
  if (ch === undefined) return true;
  if (ch === '"' || ch === "'" || ch === ',' || ch === ';') {
    return isSafeStructuredTail(
      line,
      index + 1,
      memo,
      containerEnds,
      closerRunEnds,
    );
  }
  if (ch === '}' || ch === ']' || ch === ')') {
    return isSafeStructuredTail(
      line,
      index,
      memo,
      containerEnds,
      closerRunEnds,
    );
  }
  return false;
}

const SENSITIVE_SCHEME_VALUE_RE = new RegExp(
  `(["']?${SENSITIVE_KEY_ALT_FLEX}["']?(?:\\s|\\\\+c[A-Za-z])*(?:\\\\*[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|%3[ad]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?|(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*(?:(?:${AUTH_WS_TOKEN_SRC})+(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*)*(?:3[ad]|${AUTH_WS_OR_EMPTY_SRC}(?:[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?)))\\s*)(?!(?:\\[REDACTED\\]|["']|\\\\+["']|\\\\+u002[27]))([A-Za-z][A-Za-z0-9!#$%&'*+.^_\`|~-]*)(\\s+)(?=\\S)`,
  'gi',
);
const CLI_FLAG_BOUNDARY_SRC =
  '(?:^|(?<=[ \\t])|(?<=\\\\n)|(?<=\\\\r)|(?<=\\\\t)|(?<=\\\\f))';
const CLI_FLAG_SEP_SRC = '(?:[ \\t]|\\\\+[tnrf])+';
const CLI_SENSITIVE_FLAG_RE = new RegExp(
  `(${CLI_FLAG_BOUNDARY_SRC}--(?:${SENSITIVE_KEY_ALT_FLEX}|(?:proxy-)?authorization)${CLI_FLAG_SEP_SRC})(?!\\[REDACTED\\]|["']|\\\\+["']|\\\\+u002[27])(?=\\S)`,
  'gi',
);
const CLI_SENSITIVE_QUOTED_FLAG_RE = new RegExp(
  `(${CLI_FLAG_BOUNDARY_SRC}--(?:${SENSITIVE_KEY_ALT_FLEX}|(?:proxy-)?authorization)${CLI_FLAG_SEP_SRC})(["'])`,
  'gi',
);
const MIXED_QUOTED_SENSITIVE_PREFIX_RE = new RegExp(
  `(?:["']?${SENSITIVE_KEY_ALT_FLEX}(?:["']|\\\\+["'])?(?:\\s|\\\\+c[A-Za-z])*(?:\\\\*[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|%3[ad]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?|(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*(?:(?:${AUTH_WS_TOKEN_SRC})+(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*)*(?:3[ad]|${AUTH_WS_OR_EMPTY_SRC}(?:[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?)))\\s*|${CLI_FLAG_BOUNDARY_SRC}--(?:${SENSITIVE_KEY_ALT_FLEX}|(?:proxy-)?authorization)${CLI_FLAG_SEP_SRC})`,
  'gi',
);
const REDACTED_MARKER_PREFIX_RE = new RegExp(
  `(["']?(?:${SENSITIVE_KEY_ALT_FLEX}|(?:proxy-)?authorization|(?:set-)?cookie)["']?(?:\\s|\\\\+c[A-Za-z])*(?:\\\\*[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|%3[ad]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?|(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*(?:(?:${AUTH_WS_TOKEN_SRC})+(?:%25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)(?:%25|25|&#0*37;?|&#x0*25;?|&percnt;?|\\\\+u0025|\\\\+x25)*)*(?:3[ad]|${AUTH_WS_OR_EMPTY_SRC}(?:[:=]|\\\\+u003[ad]|\\\\+U0{6}3[ad]|\\\\+N\\{U\\+0*3[ad]\\}|\\\\+x3[ad]|\\\\+0?7[25]|\\\\+u\\{0{0,8}3[ad]\\}|\\\\+x\\{0{0,8}3[ad]\\}|&#0*(?:58|61);?|&#x0*3[ad];?|&(?:equals|colon);?)))\\s*\\[REDACTED\\])`,
  'gi',
);
const AUTH_SCHEME_NAME_RE =
  /^(?:Bearer|Basic|Token|Digest|OAuth|Negotiate|AWS4-HMAC-SHA256|SCRAM-SHA-256)$/i;

function redactSensitiveSchemeValues(line: string): string {
  let out = '';
  let cursor = 0;
  SENSITIVE_SCHEME_VALUE_RE.lastIndex = 0;
  while (cursor < line.length) {
    SENSITIVE_SCHEME_VALUE_RE.lastIndex = cursor;
    const match = SENSITIVE_SCHEME_VALUE_RE.exec(line);
    if (!match) break;
    const scheme = match[2]!;
    const credentialStart = match.index + match[0].length;
    let tokenEnd = credentialStart;
    while (tokenEnd < line.length && !/\s/.test(line[tokenEnd]!)) {
      tokenEnd += 1;
    }
    const nextToken = line.slice(credentialStart, tokenEnd);
    const knownScheme = AUTH_SCHEME_NAME_RE.test(scheme);
    const looksLikeField =
      /^[A-Za-z_][A-Za-z0-9_.-]*=/.test(nextToken) ||
      nextToken === '[REDACTED]';
    if (
      nextToken === '[REDACTED]' ||
      (!knownScheme && (!/[A-Z]/.test(scheme) || looksLikeField))
    ) {
      out += line.slice(cursor, credentialStart);
      cursor = credentialStart;
      continue;
    }
    out += line.slice(cursor, match.index) + match[1]! + '[REDACTED]';
    return out;
  }
  return out + line.slice(cursor);
}

function redactUnquotedTailAware(line: string, regex: RegExp): string {
  const memo = new Map<number, boolean>();
  const containerEnds = new Map<number, number>();
  const closerRunEnds = new Map<number, number>();
  let out = '';
  let cursor = 0;
  regex.lastIndex = 0;
  while (cursor < line.length) {
    regex.lastIndex = cursor;
    const match = regex.exec(line);
    if (!match) break;
    const prefix = match[1]!;
    const valueStart = match.index + match[0].length;
    let valueEnd = valueStart;
    let stoppedAtBoundary = false;
    if (line[valueStart] === '{' || line[valueStart] === '[') {
      const containerEnd = skipStructuredValue(line, valueStart, containerEnds);
      if (containerEnd < 0) {
        out += line.slice(cursor, match.index) + prefix + '[REDACTED]';
        cursor = line.length;
        continue;
      }
      valueEnd = containerEnd;
    }
    while (valueEnd < line.length && !/\s/.test(line[valueEnd]!)) {
      const ch = line[valueEnd]!;
      if (
        ch !== '&' &&
        (ch === '"' ||
          ch === "'" ||
          ch === ',' ||
          ch === ';' ||
          ch === '}' ||
          ch === ']' ||
          ch === ')') &&
        isSafeTailBoundary(line, valueEnd, memo, containerEnds, closerRunEnds)
      ) {
        stoppedAtBoundary = true;
        break;
      }
      valueEnd += 1;
    }
    const replacement =
      stoppedAtBoundary && line[valueEnd] === ']' ? '[REDACTED' : '[REDACTED]';
    out += line.slice(cursor, match.index) + prefix + replacement;
    cursor = valueEnd;
  }
  regex.lastIndex = 0;
  return out + line.slice(cursor);
}

function redactCliQuotedFlagValues(line: string): string {
  CLI_SENSITIVE_QUOTED_FLAG_RE.lastIndex = 0;
  let match = CLI_SENSITIVE_QUOTED_FLAG_RE.exec(line);
  if (!match) return line;
  let out = '';
  let cursor = 0;
  let changed = false;
  while (match) {
    if (match.index < cursor) {
      match = CLI_SENSITIVE_QUOTED_FLAG_RE.exec(line);
      continue;
    }
    const quoteIndex = CLI_SENSITIVE_QUOTED_FLAG_RE.lastIndex - 1;
    const quote = line[quoteIndex]!;
    const valueEnd = escapedQuotedValueEnd(line, quoteIndex);
    const end = valueEnd > quoteIndex ? valueEnd : line.length;
    const closed = end > quoteIndex + 1 && line[end - 1] === quote;
    out += `${line.slice(cursor, quoteIndex + 1)}[REDACTED]`;
    cursor = closed ? end - 1 : line.length;
    changed = true;
    CLI_SENSITIVE_QUOTED_FLAG_RE.lastIndex = end;
    match = CLI_SENSITIVE_QUOTED_FLAG_RE.exec(line);
  }
  return changed ? out + line.slice(cursor) : line;
}

function redactEscapedQuotedSensitiveValues(line: string): string {
  MIXED_QUOTED_SENSITIVE_PREFIX_RE.lastIndex = 0;
  let match = MIXED_QUOTED_SENSITIVE_PREFIX_RE.exec(line);
  if (!match) return line;
  const tokens = collectEscapedQuoteTokens(line);
  let out = '';
  let cursor = 0;
  let changed = false;
  while (match) {
    const valueStart = MIXED_QUOTED_SENSITIVE_PREFIX_RE.lastIndex;
    if (match.index < cursor || line[valueStart] !== '\\') {
      match = MIXED_QUOTED_SENSITIVE_PREFIX_RE.exec(line);
      continue;
    }
    const tokenIndex = firstEscapedTokenAtOrAfter(tokens, valueStart);
    const open = tokens[tokenIndex];
    if (!open || open.start !== valueStart) {
      match = MIXED_QUOTED_SENSITIVE_PREFIX_RE.exec(line);
      continue;
    }
    const closeIndex = findClosingEscapedToken(tokens, tokenIndex);
    const close = closeIndex >= 0 ? tokens[closeIndex] : undefined;
    if (close && line.slice(open.end, close.start) === '[REDACTED]') {
      match = MIXED_QUOTED_SENSITIVE_PREFIX_RE.exec(line);
      continue;
    }
    out += `${line.slice(cursor, open.end)}[REDACTED]`;
    cursor = close ? close.start : line.length;
    changed = true;
    MIXED_QUOTED_SENSITIVE_PREFIX_RE.lastIndex = close
      ? close.end
      : line.length;
    match = MIXED_QUOTED_SENSITIVE_PREFIX_RE.exec(line);
  }
  return changed ? out + line.slice(cursor) : line;
}

function isRedactedMarkerDelimiter(
  ch: string | undefined,
  line: string,
  index: number,
): boolean {
  if (ch === undefined) return true;
  if (ch === "'") {
    // Closing quotes precede whitespace or EOL; an opening quote must not
    // terminate the tail (e.g. password: [REDACTED]'secret).
    const next = line[index + 1];
    return next === undefined || /\s/.test(next);
  }
  if (ch === '"') {
    // A double quote closes a marker tail before whitespace, EOL, or a
    // structural delimiter; an opening quote must not terminate the tail
    // (e.g. password: [REDACTED]"secret).
    const next = line[index + 1];
    return next === undefined || /[\s,;})\].:!?\x5b]/.test(next);
  }
  return /\s/.test(ch) || ',;})]"'.includes(ch) || ch === ']';
}

function redactRedactedMarkerTails(line: string): string {
  REDACTED_MARKER_PREFIX_RE.lastIndex = 0;
  let match = REDACTED_MARKER_PREFIX_RE.exec(line);
  if (!match) return line;
  let out = '';
  let cursor = 0;
  let changed = false;
  while (match) {
    if (match.index < cursor) {
      match = REDACTED_MARKER_PREFIX_RE.exec(line);
      continue;
    }
    const prefix = match[1]!;
    const after = REDACTED_MARKER_PREFIX_RE.lastIndex;
    if (
      line[after] === '\\' &&
      (line[after + 1] === '"' || line[after + 1] === "'")
    ) {
      match = REDACTED_MARKER_PREFIX_RE.exec(line);
      continue;
    }
    const colonHeaderProseAllowed =
      /(?:cookie|(?:proxy-)?authorization)/i.test(prefix) &&
      /:\s*\[REDACTED\]$/.test(prefix);
    const cookieProseAllowed =
      /cookie/i.test(prefix) && colonHeaderProseAllowed;
    if (
      (line[after] === ' ' && colonHeaderProseAllowed) ||
      (line[after] === '\t' && cookieProseAllowed)
    ) {
      match = REDACTED_MARKER_PREFIX_RE.exec(line);
      continue;
    }
    if (!isRedactedMarkerDelimiter(line[after], line, after)) {
      let end = after;
      while (!isRedactedMarkerDelimiter(line[end], line, end)) {
        end += 1;
      }
      let next = end;
      while (next < line.length && /\s/.test(line[next]!)) {
        next += 1;
      }
      if (
        line[after] === '\\' &&
        next < line.length &&
        next > end &&
        !isRedactedMarkerDelimiter(line[next], line, next) &&
        !/^[A-Za-z_][A-Za-z0-9_.-]*\s*[:=]/.test(line.slice(next))
      ) {
        out += line.slice(cursor, match.index) + prefix;
        cursor = line.length;
        changed = true;
        break;
      }
      out += line.slice(cursor, match.index) + prefix;
      cursor = end;
      changed = true;
      REDACTED_MARKER_PREFIX_RE.lastIndex = end;
      match = REDACTED_MARKER_PREFIX_RE.exec(line);
      continue;
    }
    if (after < line.length && /\s/.test(line[after]!)) {
      let next = after;
      let skippedClosingQuote = false;
      while (next < line.length) {
        while (next < line.length && /\s/.test(line[next]!)) {
          next += 1;
        }
        if (
          next < line.length &&
          (line[next] === '"' || line[next] === "'") &&
          isRedactedMarkerDelimiter(line[next], line, next)
        ) {
          next += 1;
          skippedClosingQuote = true;
          continue;
        }
        break;
      }
      if (
        next < line.length &&
        !isRedactedMarkerDelimiter(line[next], line, next) &&
        // A closing quote keeps its punctuation boundary in the spaced form.
        !(skippedClosingQuote && /[.:!?\x5b]/.test(line[next]!)) &&
        !/^[A-Za-z_][A-Za-z0-9_.-]*\s*[:=]/.test(line.slice(next))
      ) {
        out += line.slice(cursor, match.index) + prefix;
        cursor = line.length;
        changed = true;
        break;
      }
    }
    match = REDACTED_MARKER_PREFIX_RE.exec(line);
  }
  return changed ? out + line.slice(cursor) : line;
}

function collectPlainQuoteSpans(line: string): PlainQuoteSpan[] {
  const spans: PlainQuoteSpan[] = [];
  const safeTailMemo = new Map<number, boolean>();
  let inQuote: string | null = null;
  let proseQuote: string | null = null;
  let inEscaped: { char: string; open: number } | null = null;
  let open = -1;
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '\\') {
      const next = line[i + 1];
      if (next === '"' || next === "'") {
        if (inEscaped === null) {
          inEscaped = { char: next, open: i };
        } else if (inEscaped.char === next) {
          spans.push({ open: inEscaped.open, close: i });
          inEscaped = null;
        }
      }
      i += 2;
      continue;
    }
    if (inQuote !== null) {
      if (ch === inQuote) {
        spans.push({ open, close: i });
        inQuote = null;
        inEscaped = null;
      }
    } else if (proseQuote !== null) {
      if (ch === proseQuote) {
        proseQuote = null;
      } else if ((ch === '"' || ch === "'") && isFieldQuoteOpener(line, i)) {
        let close = i + 1;
        while (close < line.length) {
          if (line[close] === '\\') {
            close += 2;
            continue;
          }
          if (line[close] === ch) break;
          close += 1;
        }
        if (
          close < line.length &&
          isSafeFieldTail(line, close + 1, safeTailMemo)
        ) {
          proseQuote = null;
          inQuote = ch;
          inEscaped = null;
          open = i;
        }
      }
    } else if (ch === '"' || ch === "'") {
      if (isFieldQuoteOpener(line, i)) {
        inQuote = ch;
        open = i;
      } else if (!(ch === "'" && i > 0 && /[A-Za-z0-9]/.test(line[i - 1]!))) {
        proseQuote = ch;
      }
    }
    i += 1;
  }
  if (inQuote !== null) spans.push({ open, close: line.length });
  return spans;
}

function redactUnknownSchemeAuthHeaders(line: string): string {
  let out = '';
  let cursor = 0;
  let spans: PlainQuoteSpan[] | null = null;
  let spanIndex = 0;
  let escapedSpans: EscapedOpenSpan[] | null = null;
  let safeClosers: { '"': number[]; "'": number[] } | null = null;
  const tailMemo = new Map<number, boolean>();
  const containerEnds = new Map<number, number>();
  const closerRunEnds = new Map<number, number>();
  const getSafeClosers = (): { '"': number[]; "'": number[] } => {
    if (safeClosers === null) {
      safeClosers = { '"': [], "'": [] };
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (ch !== '"' && ch !== "'") continue;
        if (countPrecedingBackslashes(line, i) % 2 !== 0) continue;
        if (
          isSafeStructuredTail(
            line,
            i + 1,
            tailMemo,
            containerEnds,
            closerRunEnds,
          )
        ) {
          safeClosers[ch].push(i);
        }
      }
    }
    return safeClosers;
  };
  AUTH_HEADER_UNKNOWN_SCHEME_RE.lastIndex = 0;
  for (
    let match = AUTH_HEADER_UNKNOWN_SCHEME_RE.exec(line);
    match;
    match = AUTH_HEADER_UNKNOWN_SCHEME_RE.exec(line)
  ) {
    if (match.index < cursor) continue;
    const prefixEnd = match.index + match[1]!.length;
    if (spans === null) spans = collectPlainQuoteSpans(line);
    while (spanIndex < spans.length && spans[spanIndex]!.close < match.index) {
      spanIndex += 1;
    }
    let end = line.length;
    let enclosingSpan: PlainQuoteSpan | null = null;
    for (let index = spanIndex; index < spans.length; index += 1) {
      const candidate = spans[index]!;
      if (candidate.close < match.index) continue;
      if (
        match.index > candidate.open &&
        match.index < candidate.close &&
        candidate.close >= prefixEnd
      ) {
        enclosingSpan = candidate;
        break;
      }
    }
    if (enclosingSpan !== null) {
      const openChar = line[enclosingSpan.open];
      const chosen =
        openChar === '"' || openChar === "'"
          ? firstPositionAtOrAfter(getSafeClosers()[openChar], match.index + 1)
          : -1;
      end = chosen >= 0 ? chosen : enclosingSpan.close;
    }
    if (escapedSpans === null) {
      escapedSpans = collectEscapedOpenSpans(collectEscapedQuoteTokens(line));
    }
    const enclosingEscaped = enclosingEscapedSpanInSpans(
      escapedSpans,
      match.index,
    );
    if (enclosingEscaped !== null) {
      const escapedEnd = Number.isFinite(enclosingEscaped.end)
        ? enclosingEscaped.end
        : line.length;
      if (escapedEnd > end) end = escapedEnd;
    }
    if (end <= prefixEnd) end = prefixEnd;
    out += line.slice(cursor, match.index) + match[1]! + '[REDACTED]';
    cursor = end;
    AUTH_HEADER_UNKNOWN_SCHEME_RE.lastIndex = end;
  }
  AUTH_HEADER_UNKNOWN_SCHEME_RE.lastIndex = 0;
  return out ? out + line.slice(cursor) : line;
}

function redactStandaloneBearerQuotedCredentials(line: string): string {
  STANDALONE_BEARER_QUOTED_PREFIX_RE.lastIndex = 0;
  let match = STANDALONE_BEARER_QUOTED_PREFIX_RE.exec(line);
  if (!match) return line;
  let tokens: EscapedQuoteToken[] | null = null;
  let out = '';
  let cursor = 0;
  let changed = false;
  while (match) {
    if (match.index < cursor) {
      match = STANDALONE_BEARER_QUOTED_PREFIX_RE.exec(line);
      continue;
    }
    const valueStart = STANDALONE_BEARER_QUOTED_PREFIX_RE.lastIndex;
    const separator = match[1]!;
    const first = line[valueStart];
    if (
      separator.length === 0 &&
      (first === '"' || first === "'") &&
      (line[match.index - 1] === '"' || line[match.index - 1] === "'")
    ) {
      match = STANDALONE_BEARER_QUOTED_PREFIX_RE.exec(line);
      continue;
    }
    if (first === '"' || first === "'") {
      const valueEnd = escapedQuotedValueEnd(line, valueStart);
      if (valueEnd > valueStart) {
        const closed =
          valueEnd > valueStart + 1 && line[valueEnd - 1] === first;
        out += `${line.slice(cursor, valueStart + 1)}[REDACTED]`;
        cursor = closed ? valueEnd - 1 : line.length;
        changed = true;
        STANDALONE_BEARER_QUOTED_PREFIX_RE.lastIndex = closed
          ? valueEnd
          : line.length;
        match = STANDALONE_BEARER_QUOTED_PREFIX_RE.exec(line);
        continue;
      }
    } else if (first === '\\') {
      if (tokens === null) tokens = collectEscapedQuoteTokens(line);
      const tokenIndex = firstEscapedTokenAtOrAfter(tokens, valueStart);
      const open = tokens[tokenIndex];
      if (open && open.start === valueStart) {
        const closeIndex = findClosingEscapedToken(tokens, tokenIndex);
        const close = closeIndex >= 0 ? tokens[closeIndex] : undefined;
        const content = close
          ? line.slice(open.end, close.start)
          : line.slice(open.end);
        if (
          (close && content === '[REDACTED]') ||
          /^[\s,;:}\])]*$/.test(content) ||
          (!close &&
            separator.length === 0 &&
            (line[match.index - 1] === '"' || line[match.index - 1] === "'"))
        ) {
          if (close && content === '[REDACTED]') {
            STANDALONE_BEARER_QUOTED_PREFIX_RE.lastIndex = close.end;
          }
          match = STANDALONE_BEARER_QUOTED_PREFIX_RE.exec(line);
          continue;
        }
        out += `${line.slice(cursor, open.end)}[REDACTED]`;
        cursor = close ? close.start : line.length;
        changed = true;
        STANDALONE_BEARER_QUOTED_PREFIX_RE.lastIndex = close
          ? close.end
          : line.length;
        match = STANDALONE_BEARER_QUOTED_PREFIX_RE.exec(line);
        continue;
      }
    } else if (separator.includes('\\') || hasControlChar(separator)) {
      BEARER_UNQUOTED_TOKEN_RE.lastIndex = valueStart;
      const token = BEARER_UNQUOTED_TOKEN_RE.exec(line);
      if (token) {
        const tokenEnd = valueStart + token[0].length;
        out += `${line.slice(cursor, valueStart)}[REDACTED]`;
        cursor = tokenEnd;
        changed = true;
        STANDALONE_BEARER_QUOTED_PREFIX_RE.lastIndex = tokenEnd;
        match = STANDALONE_BEARER_QUOTED_PREFIX_RE.exec(line);
        continue;
      }
    }
    match = STANDALONE_BEARER_QUOTED_PREFIX_RE.exec(line);
  }
  return changed ? out + line.slice(cursor) : line;
}

function redactSingleLogLine(line: string): string {
  resetTailScanContext(line);
  const withAuth = redactAuthorizationQuotedValues(
    redactAuthEscapedJsonSiblingValues(
      redactAuthorizationHeaderQuotedValue(
        redactEntityQuotedAuthorizationValues(
          redactEscapedCookieHeaders(
            redactEscapedQuotedCookieHeaders(redactEscapedJsonPairs(line)),
          )
            .replace(BEARER_OR_BASIC_RE, '$1 [REDACTED]')
            .replace(
              URL_USERINFO_RE,
              (
                _match: string,
                scheme: string,
                _user: string,
                password?: string,
              ) =>
                password === undefined
                  ? `${scheme}[REDACTED]@`
                  : `${scheme}[REDACTED]:[REDACTED]@`,
            ),
        ),
      ).replace(DIGEST_AUTH_RE, '$1[REDACTED]'),
    ),
  );
  let redacted = redactUnquotedTailAware(
    redactUnknownSchemeAuthHeaders(withAuth),
    AUTH_HEADER_UNQUOTED_RE,
  )
    .replace(COOKIE_HEADER_UNQUOTED_RE, '$1[REDACTED]')
    .replace(SENSITIVE_KV_QUOTED_RE, '$1"[REDACTED]"');
  redacted = redactUnquotedTailAware(
    redactSensitiveSchemeValues(redacted),
    SENSITIVE_KV_UNQUOTED_RE,
  );
  redacted = redactCliQuotedFlagValues(redacted);
  redacted = redactUnquotedTailAware(redacted, CLI_SENSITIVE_FLAG_RE);
  redacted = redactEscapedQuotedSensitiveValues(redacted);
  redacted = redactRedactedMarkerTails(redacted);
  redacted = redactStandaloneBearerQuotedCredentials(redacted);
  const finished = redacted
    .replace(SK_TOKEN_RE, '[REDACTED]')
    .replace(GITHUB_TOKEN_RE, '[REDACTED]')
    .replace(GITHUB_PAT_RE, '[REDACTED]')
    .replace(AWS_KEY_RE, '[REDACTED]')
    .replace(ALIBABA_KEY_RE, '[REDACTED]')
    .replace(GCP_API_KEY_RE, '[REDACTED]')
    .replace(SLACK_TOKEN_RE, '[REDACTED]')
    .replace(AWS_QUERY_SIGNATURE_RE, '$1[REDACTED]')
    .replace(AZURE_QUERY_SIGNATURE_RE, '$1[REDACTED]')
    .replace(JWT_TOKEN_RE, '[REDACTED]')
    .replace(GLUED_AFTER_REDACTED_QUOTE_RE, '$1[REDACTED]');
  return scanForSecrets(finished).length > 0 ? '[REDACTED]' : finished;
}

function redactPemAwareLine(
  line: string,
  inPemPrivateKey: boolean,
): { redacted: string; inPemPrivateKey: boolean } {
  // Handles any number of PEM blocks on one line iteratively by index, so a
  // line packed with blocks costs linear time and no call stack.
  let prefix = '';
  let pos = 0;
  let inPem = inPemPrivateKey;

  for (;;) {
    if (inPem) {
      const endMatch = findFrom(PEM_PRIVATE_KEY_END_SCAN_RE, line, pos);
      if (!endMatch) {
        return { redacted: `${prefix}[REDACTED]`, inPemPrivateKey: true };
      }
      if (endMatch.index > pos) {
        prefix += '[REDACTED] ';
      }
      prefix += endMatch[0];
      pos = endMatch.index + endMatch[0].length;
      inPem = false;
      continue;
    }

    const beginMatch = findFrom(PEM_PRIVATE_KEY_BEGIN_SCAN_RE, line, pos);
    if (!beginMatch) {
      return {
        redacted: `${prefix}${redactSingleLogLine(line.slice(pos))}`,
        inPemPrivateKey: false,
      };
    }
    if (beginMatch.index > pos) {
      prefix += redactSingleLogLine(line.slice(pos, beginMatch.index));
    }
    prefix += beginMatch[0];
    pos = beginMatch.index + beginMatch[0].length;
    const sameLineEnd = findFrom(PEM_PRIVATE_KEY_END_SCAN_RE, line, pos);
    if (sameLineEnd) {
      prefix += ' [REDACTED] ';
      prefix += sameLineEnd[0];
      pos = sameLineEnd.index + sameLineEnd[0].length;
      continue;
    }
    const trailing = line.slice(pos).trim().length > 0 ? ' [REDACTED]' : '';
    return { redacted: `${prefix}${trailing}`, inPemPrivateKey: true };
  }
}

export function redactDaemonLogText(text: string): string {
  if (!text.includes('\n') && !PEM_PRIVATE_KEY_BEGIN_RE.test(text)) {
    return redactSingleLogLine(text);
  }
  const lines = text.split('\n');
  let inPem = false;
  const out = new Array<string>(lines.length);
  const suffixHasPemEnd = new Array<boolean>(lines.length + 1).fill(false);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    suffixHasPemEnd[i] =
      suffixHasPemEnd[i + 1]! ||
      findFrom(PEM_PRIVATE_KEY_END_SCAN_RE, lines[i]!, 0) !== null;
  }
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const hasCr = rawLine.endsWith('\r');
    const clean = hasCr ? rawLine.slice(0, -1) : rawLine;
    const headerInsideUnterminatedPem: boolean = inPem && !suffixHasPemEnd[i];
    if (DAEMON_LOG_HEADER_RE.test(clean) && !(inPem && suffixHasPemEnd[i])) {
      inPem = false;
    }
    const result = redactPemAwareLine(
      clean,
      inPem || headerInsideUnterminatedPem,
    );
    inPem = result.inPemPrivateKey || headerInsideUnterminatedPem;
    out[i] = hasCr ? `${result.redacted}\r` : result.redacted;
  }
  return out.join('\n');
}

function parseLogsQuery(req: Request): ParsedLogsQuery {
  let tailLines = DEFAULT_DAEMON_LOG_TAIL_LINES;
  const rawTail = req.query['tailLines'];
  if (rawTail !== undefined) {
    if (typeof rawTail !== 'string' || !/^[1-9]\d*$/.test(rawTail)) {
      return {
        ok: false,
        code: 'invalid_tail_lines',
        error: `tailLines must be a positive integer between 1 and ${MAX_DAEMON_LOG_TAIL_LINES}`,
      };
    }
    const parsed = Number(rawTail);
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < 1 ||
      parsed > MAX_DAEMON_LOG_TAIL_LINES
    ) {
      return {
        ok: false,
        code: 'invalid_tail_lines',
        error: `tailLines must be a positive integer between 1 and ${MAX_DAEMON_LOG_TAIL_LINES}`,
      };
    }
    tailLines = parsed;
  }

  let level: DaemonLogLevelFilter | undefined;
  const rawLevel = req.query['level'];
  if (rawLevel !== undefined) {
    if (typeof rawLevel !== 'string') {
      return {
        ok: false,
        code: 'invalid_log_level',
        error: 'level must be one of INFO, WARN, ERROR',
      };
    }
    const upper = rawLevel.toUpperCase() as DaemonLogLevelFilter;
    if (!VALID_LEVELS.has(upper)) {
      return {
        ok: false,
        code: 'invalid_log_level',
        error: 'level must be one of INFO, WARN, ERROR',
      };
    }
    level = upper;
  }

  let search: string | undefined;
  const rawSearch = req.query['search'];
  if (rawSearch !== undefined) {
    if (
      typeof rawSearch !== 'string' ||
      rawSearch.length > MAX_DAEMON_LOG_SEARCH_LENGTH ||
      CONTROL_CHAR_RE.test(rawSearch)
    ) {
      return {
        ok: false,
        code: 'invalid_log_search',
        error: `search must be a string up to ${MAX_DAEMON_LOG_SEARCH_LENGTH} characters without control characters`,
      };
    }
    if (rawSearch.length > 0) {
      search = rawSearch;
    }
  }

  return {
    ok: true,
    tailLines,
    ...(level ? { level } : {}),
    ...(search ? { search } : {}),
  };
}

class UnsafeLogPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeLogPathError';
  }
}

interface TailReadResult {
  text: string;
  fileSizeBytes: number;
  byteWindowTruncated: boolean;
}

export async function readBoundedLogTail(
  logPath: string,
  maxBytes: number,
): Promise<TailReadResult | null> {
  const opened = await openNoFollowRegularFileForRead(logPath);
  if (!opened.ok) {
    if (opened.kind === 'missing') return null;
    throw new UnsafeLogPathError(
      opened.kind === 'symlink'
        ? 'Daemon log path is a symbolic link'
        : 'Daemon log path is not a regular file',
    );
  }
  const handle = opened.handle;
  try {
    const fileSizeBytes = opened.stat.size;
    if (fileSizeBytes === 0) {
      return { text: '', fileSizeBytes: 0, byteWindowTruncated: false };
    }

    const byteWindowTruncated = fileSizeBytes > maxBytes;
    const readLength = Math.min(fileSizeBytes, maxBytes);
    const offset = fileSizeBytes - readLength;
    const buffer = Buffer.allocUnsafe(readLength);

    let totalRead = 0;
    while (totalRead < readLength) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        readLength - totalRead,
        offset + totalRead,
      );
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }

    const slice = buffer.subarray(0, totalRead);
    let text: string;
    if (offset > 0 && slice.length > 0) {
      const firstNewline = slice.indexOf(0x0a);
      text =
        firstNewline >= 0
          ? trimToFirstLogRecord(
              slice.subarray(firstNewline + 1).toString('utf8'),
            )
          : '';
    } else {
      text = slice.toString('utf8');
    }

    return {
      text,
      fileSizeBytes,
      byteWindowTruncated,
    };
  } finally {
    await handle.close();
  }
}

// A truncated tail window can start inside a multi-line record (for example a
// PEM private-key block whose BEGIN line was cut away). Fail closed: drop
// leading partial lines before the first complete timestamped record header
// and keep that header as the parse anchor so records start with full context.
function trimToFirstLogRecord(text: string): string {
  let start = 0;
  let inUnanchoredPem = false;
  while (start < text.length) {
    const lineEnd = text.indexOf('\n', start);
    const end = lineEnd === -1 ? text.length : lineEnd;
    const line = text.slice(start, end).replace(/\r$/, '');
    const nextStart = lineEnd === -1 ? text.length : lineEnd + 1;
    if (inUnanchoredPem) {
      if (findFrom(PEM_PRIVATE_KEY_END_SCAN_RE, line, 0) !== null) {
        inUnanchoredPem = false;
      }
      start = nextStart;
      if (lineEnd === -1) break;
      continue;
    }
    const isHeaderLine = DAEMON_LOG_HEADER_RE.test(line);
    const beginMatch = isHeaderLine
      ? null
      : findFrom(PEM_PRIVATE_KEY_BEGIN_SCAN_RE, line, 0);
    if (beginMatch) {
      const sameLineEnd = findFrom(
        PEM_PRIVATE_KEY_END_SCAN_RE,
        line,
        beginMatch.index + beginMatch[0].length,
      );
      if (!sameLineEnd) {
        inUnanchoredPem = true;
        start = nextStart;
        if (lineEnd === -1) break;
        continue;
      }
    }
    if (isHeaderLine) {
      if (findFrom(PEM_PRIVATE_KEY_BEGIN_SCAN_RE, line, 0) !== null) {
        return text.slice(start);
      }
      let skippedUnanchoredEnd = false;
      let sawBegin = false;
      let scanStart = nextStart;
      while (scanStart < text.length) {
        const scanEnd = text.indexOf('\n', scanStart);
        const scanLineEnd = scanEnd === -1 ? text.length : scanEnd;
        const scanLine = text.slice(scanStart, scanLineEnd).replace(/\r$/, '');
        if (findFrom(PEM_PRIVATE_KEY_BEGIN_SCAN_RE, scanLine, 0) !== null) {
          sawBegin = true;
        }
        if (findFrom(PEM_PRIVATE_KEY_END_SCAN_RE, scanLine, 0) !== null) {
          if (!sawBegin) {
            skippedUnanchoredEnd = true;
            start = scanEnd === -1 ? text.length : scanEnd + 1;
          }
          break;
        }
        if (DAEMON_LOG_HEADER_RE.test(scanLine)) break;
        if (scanEnd === -1) break;
        scanStart = scanEnd + 1;
      }
      if (skippedUnanchoredEnd) continue;
      return text.slice(start);
    }
    if (lineEnd === -1) break;
    start = nextStart;
  }
  return '';
}

export function parseDaemonLogEntries(text: string): DaemonLogEntry[] {
  if (!text) return [];
  const rawLines = text.split(/\r?\n/);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const entries: DaemonLogEntry[] = [];
  let inPemPrivateKey = false;
  const suffixHasPemEnd = new Array<boolean>(rawLines.length + 1).fill(false);
  for (let i = rawLines.length - 1; i >= 0; i -= 1) {
    suffixHasPemEnd[i] =
      suffixHasPemEnd[i + 1]! ||
      findFrom(PEM_PRIVATE_KEY_END_SCAN_RE, rawLines[i]!, 0) !== null;
  }
  for (let lineIndex = 0; lineIndex < rawLines.length; lineIndex += 1) {
    const line = rawLines[lineIndex]!;
    const match = DAEMON_LOG_HEADER_RE.exec(line);
    if (match && !(inPemPrivateKey && suffixHasPemEnd[lineIndex])) {
      const timestamp = match[1]!;
      const level = match[2] as DaemonLogLevelFilter;
      // A timestamped header resets unclosed PEM state so an unterminated key
      // fragment cannot swallow subsequent entries, unless a closing END marker
      // still follows in this window (the header is then inside the key block).
      // A header-shaped line inside an unterminated block is still emitted, but
      // following continuation lines stay PEM-redacted until a real END.
      const headerInsideUnterminatedPem: boolean =
        inPemPrivateKey && !suffixHasPemEnd[lineIndex];
      const result = redactPemAwareLine(match[3]!, inPemPrivateKey);
      inPemPrivateKey = result.inPemPrivateKey || headerInsideUnterminatedPem;
      const message = result.redacted;
      entries.push({
        timestamp,
        level,
        message,
        raw: `${timestamp} [${level}] [DAEMON] ${message}`,
      });
      continue;
    }

    const result = redactPemAwareLine(line, inPemPrivateKey);
    inPemPrivateKey = result.inPemPrivateKey;
    const redactedLine = result.redacted;
    const previous = entries[entries.length - 1];
    if (previous && previous.level !== 'UNKNOWN') {
      previous.message = `${previous.message}\n${redactedLine}`;
      previous.raw = `${previous.raw}\n${redactedLine}`;
    } else {
      entries.push({
        timestamp: null,
        level: 'UNKNOWN',
        message: redactedLine,
        raw: redactedLine,
      });
    }
  }
  return entries;
}

/**
 * Registers the process-global read-only daemon log tail endpoint:
 * - `GET /daemon/logs`: bounded, credential-redacted tail of the active daemon
 *   log file with optional `tailLines`, `level`, and literal `search` filters.
 *
 * Ownership: process-global (exposes the shared daemon process log). Restricted
 * to the primary listener and runtime credential, matching `/daemon/cleanup`
 * and `/daemon/update`.
 */
export function registerDaemonLogsRoutes(
  app: Application,
  deps: DaemonLogsRouteDeps,
): void {
  const canControl = createPrimaryRuntimeCredentialGate(deps.runtimeToken);

  const primaryOnly: RequestHandler = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (canControl(req)) {
      next();
      return;
    }
    res.status(403).json({
      error:
        'Daemon logs require the primary daemon connection and runtime credential',
      code: 'logs_connection_unsupported',
    });
  };

  app.get('/daemon/logs', primaryOnly, async (req, res) => {
    const parsed = parseLogsQuery(req);
    if (!parsed.ok) {
      res.status(400).json({
        error: parsed.error,
        code: parsed.code,
      });
      return;
    }

    const generatedAt = new Date().toISOString();
    const logger = deps.daemonLog;
    if (!logger) {
      const body: DaemonLogsResponse = {
        available: false,
        reason: 'log_unavailable',
        mode: 'stderr-only',
        health: 'degraded',
        truncated: false,
        totalMatched: 0,
        returnedCount: 0,
        fileSizeBytes: 0,
        generatedAt,
        entries: [],
      };
      res.status(200).json(body);
      return;
    }

    const status = logger.getStatus();
    const logPath = logger.getLogPath();
    if (status.mode === 'stderr-only') {
      const body: DaemonLogsResponse = {
        available: false,
        reason: 'stderr_only',
        mode: status.mode,
        health: status.health,
        truncated: false,
        totalMatched: 0,
        returnedCount: 0,
        fileSizeBytes: 0,
        generatedAt,
        entries: [],
      };
      res.status(200).json(body);
      return;
    }

    if (!logPath) {
      const body: DaemonLogsResponse = {
        available: false,
        reason: 'log_unavailable',
        mode: status.mode,
        health: status.health,
        truncated: false,
        totalMatched: 0,
        returnedCount: 0,
        fileSizeBytes: 0,
        generatedAt,
        entries: [],
      };
      res.status(200).json(body);
      return;
    }

    try {
      const tail = await readBoundedLogTail(logPath, MAX_DAEMON_LOG_READ_BYTES);
      if (tail === null) {
        const body: DaemonLogsResponse = {
          available: false,
          reason: 'log_unavailable',
          mode: status.mode,
          health: status.health,
          logPath,
          truncated: false,
          totalMatched: 0,
          returnedCount: 0,
          fileSizeBytes: 0,
          generatedAt,
          entries: [],
        };
        res.status(200).json(body);
        return;
      }

      const allEntries = parseDaemonLogEntries(tail.text);
      const needle = parsed.search?.toLowerCase();
      const filtered = allEntries.filter((entry) => {
        if (parsed.level && entry.level !== parsed.level) {
          return false;
        }
        if (needle !== undefined) {
          return entry.raw.toLowerCase().includes(needle);
        }
        return true;
      });

      const entries = filtered.slice(-parsed.tailLines);
      const body: DaemonLogsResponse = {
        available: true,
        mode: status.mode,
        health: status.health,
        logPath,
        truncated:
          tail.byteWindowTruncated || filtered.length > parsed.tailLines,
        totalMatched: filtered.length,
        returnedCount: entries.length,
        fileSizeBytes: tail.fileSizeBytes,
        generatedAt,
        entries,
      };
      res.status(200).json(body);
    } catch (error) {
      if (error instanceof UnsafeLogPathError) {
        res.status(403).json({
          error: error.message,
          code: 'log_path_rejected',
        });
        return;
      }
      writeStderrLine(
        `qwen serve: /daemon/logs failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      res.status(500).json({
        error: 'Failed to read daemon logs',
        code: 'daemon_logs_read_failed',
      });
    }
  });
}
