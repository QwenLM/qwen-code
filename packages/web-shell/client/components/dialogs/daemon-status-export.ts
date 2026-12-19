/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonStatusReport,
  DaemonStatusReportIssue,
  DaemonStatusReportLevel,
  ManagedLocalOpsStatusResponse,
} from '@qwen-code/sdk/daemon';
import { formatManagedLocalOpsExportLines } from '../managed/managed-local-ops-diagnostics';
import type { DiskFreshnessState } from './daemon-disk-copy';
import {
  ENGLISH_FRESHNESS_LABELS,
  formatDiskCarriedAgeClause,
  formatDiskInodeAgeClause,
  getDiskFreshness,
} from './daemon-disk-copy';
import {
  connectionBacklogFrames,
  isFullReportFresher,
} from './daemon-status-format';

/**
 * Freshness suffix for the export's `Level:` line. Exhaustive over the state
 * union with no `default`, like the card's `freshnessLine`: a new kind must be
 * a compile error here too, not a silently missing qualifier. Renders from the
 * classifier's own instants and the shared English phrases, so the export and
 * the card cannot drift to two spellings or two derivations of the same time.
 * `complete` is a deliberate no-suffix arm; `pending` is intercepted by the
 * caller, which composes its own `not yet sampled` line from the same state.
 */
function diskFreshnessSuffix(state: DiskFreshnessState): string {
  const l = ENGLISH_FRESHNESS_LABELS;
  switch (state.kind) {
    case 'stalled':
      return ` (${l.noReadingSince(state.at)}; ${l.lastAttempt(state.attempt)})`;
    case 'stalledPartial':
      return ` (${l.partial}; ${l.noReadingSince(state.at)}; ${l.lastAttempt(state.attempt)})`;
    case 'partial':
      // A first partial tick that did stamp its mount has a reading time the
      // client holds; omitting it would drop evidence the card prints. Older
      // daemons omit per-mount stamps and keep the bare qualifier.
      return state.at
        ? ` (${l.partial}; sampled ${state.at})`
        : ` (${l.partial})`;
    case 'partialAfterComplete':
      // A mount re-read after the last complete sample carries a reading time
      // the card prints, and its own row gets no carried-age clause because
      // its stamp equals the tick, so the header is the only place it appears.
      return ` (sampled ${state.at}; ${l.lastComplete(state.lastComplete)})`;
    case 'complete':
      return '';
    case 'pending':
      // Unreachable from this caller: it renders `not yet sampled` itself.
      return '';
  }
}

export interface DaemonDiagnosticsExportInput {
  /** Active live summary report (or full fallback when summary is missing). */
  report: DaemonStatusReport;
  /** Optional loaded `detail=full` report for sessions / workspace / auth overview. */
  fullReport?: DaemonStatusReport;
  /** Effective status badge level after combining summary, full, and overload state. */
  effectiveStatus: DaemonStatusReportLevel;
  /** Deduplicated issues currently surfaced to the operator. */
  issues: readonly DaemonStatusReportIssue[];
  /** Optional overload detail/refusal message. */
  overloadHint?: string;
  /**
   * Whether the summary poll failed. Mirrors the dialog's overload arbitration:
   * on a tied or unparseable summary timestamp an errored poll falls back to the
   * full report, so the clipboard cannot show a healthier reading than the card.
   */
  summaryErrored?: boolean;
  /** Optional local Managed runtime ops snapshot (when running `qwen serve --managed`). */
  managedLocalOps?: ManagedLocalOpsStatusResponse | null;
  /** Optional error from fetching local Managed runtime diagnostics. */
  managedLocalOpsError?: string | null;
}

const REDACTED = '[REDACTED]';

const SENSITIVE_SUMMARY_KEY_RE =
  /(?:token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|cookie|auth(?:orization)?)/i;

// One vocabulary of credential-bearing names. An HTTP header, a JSON field and
// an env/assignment key are the same assignment spelled with different
// delimiters, so the rules below are generated from this list rather than
// enumerating each entrance form separately.
const SECRET_KEY_NAMES = [
  'access[_-]?tokens?',
  'refresh[_-]?tokens?',
  'id[_-]?tokens?',
  'bearer[_-]?tokens?',
  'auth[_-]?tokens?',
  'session[_-]?tokens?',
  'client[_-]?tokens?',
  'tokens?',
  'api[_-]?keys?',
  'account[_-]?keys?',
  'api[_-]?secrets?',
  'client[_-]?secrets?',
  'signing[_-]?secrets?',
  'private[_-]?keys?',
  'secrets?',
  'passwords?',
  'passwd',
  'credentials?',
  'session[_-]?id',
  '_authToken',
  'aws[_-]?(?:secret[_-]?)?access[_-]?key(?:[_-]?id)?',
  'aws[_-]?session[_-]?token',
  'secret[_-]?access[_-]?keys?',
  // Separator-less spellings the repo's own credential-name authority
  // (scripts/verify-pr-bwrap-host.mjs SECRET_ENV_NAME_RE) lists as exceptions.
  'pgpassword',
  'mysql[_-]?pwd',
  // The authority also marks the whole connection string secret, not just its
  // userinfo: an opaque `DATABASE_URL=<token>` carries no `user:pass@` for the
  // URL rule to catch.
  '(?:database|redis|mongo(?:db)?|postgres|mysql|pg)[_-]?(?:url|uri)',
  'access[_-]?keys?',
].join('|');

// Structural rule, not another spelling list: mirrors that same authority's
// segment test — a name is secret when a credential word is a whole
// underscore-delimited segment (`X_TOKEN`, `X_PASSWORD`, `AWS_SECRET_…_KEY`).
// Underscore-only and segment-anchored so `sort-key`, `tokenizer`, `keyword`,
// `monkey` and a bare `pwd=/work/demo` stay byte-identical.
// `AUTH`/`KEY` are absent here: the authority anchors them at the END of the
// name (`_(?:AUTH|KEY)$`), so `SORT_KEY_PREFIX` is not a credential. They live in
// SECRET_ENV_SUFFIX_KEY, which has no trailing-segment tail.
const SECRET_ENV_SEGMENT_KEY = String.raw`[A-Za-z][A-Za-z0-9]{0,120}_(?:TOKEN|SECRET|API_KEY|PRIVATE_KEY|JWT|PASSWORD|PASS|PAT|CREDENTIAL|COOKIE)(?:_[A-Za-z0-9]+)*`;

// Whole-segment mirror of that authority, for every assignment spelling.
// The authority's test is `(?:^|_)WORD(?:_|$)`: the credential word may be the
// entire name or ANY underscore-delimited segment, with any number of prefix
// segments. A single-prefix rule missed `MY_APP_JWT`, `CI_BOT_PAT` and bare
// `JWT`. Bounded, `_`-free segments keep the split unambiguous (linear scanning)
// and keep `tokenizer`, `keyword`, `monkey`, `secretary` intact, because the word
// must be a whole segment delimited by `_` or the name's ends.
// No plural `S?`: the authority's whole-segment test does not match `TOKENS` or
// `CREDENTIALS`, so `TOKENS_LIMIT=100000` / `CREDENTIALS_SUPPORTED=2` are limits,
// not credentials, and must stay readable in a pasted report.
// Eight segments per side, not four: the authority has no segment-count limit,
// and a four-segment bound leaked `TOKEN_A_B_C_D_E` and `MY_APP_TOKEN_A_B_C_D_E`
// in every entrance. The bound is what keeps the work per start position
// constant — the prefix is tried at every position, so it must stay bounded,
// while `_`-free segments make each attempt unambiguous. A name with more than
// eight segments on either side is outside the mirror (documented residual).
const SECRET_ENV_NAME_KEY = String.raw`(?:[A-Za-z][A-Za-z0-9]{0,60}_){0,8}(?:TOKEN|SECRET|API_KEY|PRIVATE_KEY|JWT|PASSWORD|PASS|PAT|CREDENTIAL|AUTH_SOCK|AUTH_CONFIG|COOKIE)(?:_[A-Za-z0-9]{1,60}){0,8}`;
// `…_AUTH` / `…_KEY` require a preceding segment AND end the name: bare
// `auth`/`key` are ordinary words, and the authority anchors these two as
// `_(?:AUTH|KEY)$`, so neither a plural nor a trailing segment qualifies.
const SECRET_ENV_SUFFIX_KEY = String.raw`[A-Za-z][A-Za-z0-9_]{0,120}_(?:AUTH|KEY)`;

// `<prefix>_<suffix>` names (OPENAI_API_KEY, GITHUB_TOKEN, x-acs-…-access-token).
// Require underscore before `key` (hyphenated secret key names like `api-key`
// live in SECRET_KEY_NAMES) so ordinary hyphenated identifiers like `sort-key`
// stay intact. The length bound keeps backtracking linear on hostile input.
const COMPOUND_SECRET_KEY = String.raw`[A-Za-z][A-Za-z0-9_-]{0,120}(?:[_-](?:tokens?|secrets?|passwords?|passwd|signature)|_keys?)`;

// `key: value`, `key=value` and `key => value` are the same assignment.
const ASSIGN_SEP = String.raw`\s*[:=]>?\s*`;

// Auth-header names carry `<scheme> <credential>`; the scheme word is not secret.
const AUTH_HEADER_NAMES =
  'authorization|proxy-authorization|x-api-key|x-auth-token|x-acs-dingtalk-access-token';

// Recognized auth schemes may fold onto a continuation line. An unlisted
// scheme may only fold onto an INDENTED continuation, and its value is then
// redacted wholesale: without the indent, `AUTHORIZATION=abcdef\nrest of dump`
// would treat the credential as a scheme word and leave it in place.
const FOLDABLE_AUTH_SCHEMES =
  'bearer|basic|digest|negotiate|ntlm|oauth|hmac|token|aws4(?:-[a-z0-9-]+)?|apikey|bot|qqbot|ssws';

// Quoted spans honour backslash escapes, JSON-escaped `\"...\"` pairs, and
// truncated/dangling quotes so a cut-off `"s3cret` still redacts. The dangling
// branch terminates at END OF LINE, not end of input: without the lookahead a
// cut-off quote followed by more log lines matched nothing at all and the
// credential survived verbatim.
const QUOTED = String.raw`(?:\\"(?:[^"\\\r\n]|\\(?!").)*(?:\\"|(?=[\r\n]|$))|"(?:[^"\\\r\n]|\\.)*(?:"|(?=[\r\n]|$))|'(?:[^'\\\r\n]|\\.)*(?:'|(?=[\r\n]|$)))`;

// One value matcher: a structured scheme's first `param="value"`, a quoted span
// (apostrophes included), or a bare token. The `param=` alternative comes first
// so a Digest/OAuth first parameter is consumed whole instead of leaving its
// quoted value behind. An already-redacted span is consumed as one unit: an
// earlier pass may have rewritten part of the value (`postgres://[REDACTED]@h`),
// and stopping at its `]` used to emit a second marker plus a stray bracket.
const SECRET_VALUE = String.raw`(?:[A-Za-z0-9._-]+=${QUOTED}|${QUOTED}|(?:\[REDACTED\]|[^\s,;'"}\]])+)`;

// A listed scheme's bare credential runs to END OF LINE. The single-token value
// matcher left the tail of a multi-word or bracketed dump verbatim
// (`Bearer <token> <more>` leaked `<more>`; `Bearer <token>[0]` left a stray
// `]`). Quoted values and `param="…"` structured clauses are excluded so the
// Digest/OAuth trailing-param pass keeps its own shape.
const AUTH_SCHEME_LINE_RE = new RegExp(
  String.raw`(\\"|["']?)(\b(?:${AUTH_HEADER_NAMES})\b)\1(${ASSIGN_SEP})(${FOLDABLE_AUTH_SCHEMES})[ \t]+(?!\[REDACTED\])(?![A-Za-z0-9._-]+=)(?!["'])([^\r\n]+)`,
  'gi',
);

// A scheme word with no value after it is a mechanism name, not a credential:
// `Authorization: Bearer` must keep `Bearer` rather than redact the only word
// that says which scheme failed.
const AUTH_ASSIGNMENT_RE = new RegExp(
  String.raw`(\\"|["']?)(\b(?:${AUTH_HEADER_NAMES})\b)\1(${ASSIGN_SEP})(?!(?:${FOLDABLE_AUTH_SCHEMES})[ \t]+\[REDACTED\])(?:([A-Za-z][A-Za-z0-9._+-]*)[ \t]+|(${FOLDABLE_AUTH_SCHEMES})([ \t]*\r?\n[ \t]*)|([A-Za-z][A-Za-z0-9._+-]*)([ \t]*\r?\n[ \t]+))?(?!\[REDACTED\])(?!(?:${FOLDABLE_AUTH_SCHEMES})[ \t]*(?=[\r\n]|$))(${SECRET_VALUE})`,
  'gi',
);

const SECRET_ASSIGNMENT_RE = new RegExp(
  String.raw`(\\"|["']?)(\b(?:${SECRET_KEY_NAMES}|${COMPOUND_SECRET_KEY}|${SECRET_ENV_SEGMENT_KEY})\b)\1(${ASSIGN_SEP})(?!\[REDACTED\])(${SECRET_VALUE})`,
  'gi',
);

// The authority governs credential NAMES, and a name does not stop being a
// credential when the dump spells the assignment with a colon or quotes the
// key: `MY_APP_JWT: <token>` and `{"MY_APP_JWT":"<token>"}` are the same env
// assignment as `MY_APP_JWT=<token>`, so the mirror uses ASSIGN_SEP and the
// optional quote pair. The cost is deliberate and bounded: a colon-form key the
// authority marks secret (`pass: 12`, `AUTH_SOCK: /tmp/daemon.sock`) is redacted
// too. Every label this module's own formatter emits was measured byte-identical.
const SECRET_ENV_ASSIGNMENT_RE = new RegExp(
  String.raw`(\\"|["']?)(\b(?:${SECRET_ENV_NAME_KEY}|${SECRET_ENV_SUFFIX_KEY})\b)\1(${ASSIGN_SEP})(?!\[REDACTED\])(${SECRET_VALUE})`,
  'gi',
);

// Cookie values are a whole `a=1; b=2` list, so an unquoted value consumes the
// rest of the line instead of stopping at the first separator.
const COOKIE_ASSIGNMENT_RE = new RegExp(
  String.raw`(\\"|["']?)(\b(?:set-cookie|cookie)\b)\1(${ASSIGN_SEP})(?!\[REDACTED\])(${QUOTED}|[^\r\n]+)`,
  'gi',
);

// Multi-parameter auth schemes (Digest, AWS4, OAuth) carry further credentials
// in trailing named params. The clause must start at a REAL auth header key, not
// at any line merely mentioning the scheme word: prose such as
// `OAuth login failed: response=401` or `workspace digest mismatch: response=409`
// has no header key, so its status code survives for triage. The body crosses
// obs-fold continuations (a newline followed by indentation), because a wrapped
// Digest/SigV4 header keeps `response=` / `Signature=` on the next line; a
// top-level (unindented) line still ends the clause.
const STRUCTURED_AUTH_CLAUSE_RE = new RegExp(
  String.raw`(?:\\"|["']?)\b(?:authorization|proxy-authorization)\b(?:\\"|["']?)${ASSIGN_SEP}(?:Digest|AWS4(?:-[A-Za-z0-9-]+)?|OAuth)(?:[^\r\n]|[\r\n]+[ \t]+)+`,
  'gi',
);

const AUTH_TRAILING_PARAM_RE = new RegExp(
  String.raw`\b(username|response|cnonce|opaque|password|passwd|signature|oauth_token|oauth_signature|oauth_consumer_key)(${ASSIGN_SEP})(?!\[REDACTED\])(${SECRET_VALUE})`,
  'gi',
);

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

/** Redacts a value while preserving balanced surrounding quotes so JSON stays shaped. */
function redactValue(raw: string): string {
  if (raw.startsWith('\\"')) {
    return raw.length >= 4 && raw.endsWith('\\"')
      ? `\\"${REDACTED}\\"`
      : `\\"${REDACTED}`;
  }
  const quote = raw.startsWith('"') || raw.startsWith("'") ? raw[0] : '';
  if (!quote) return REDACTED;
  return raw.length >= 2 && raw.endsWith(quote)
    ? `${quote}${REDACTED}${quote}`
    : `${quote}${REDACTED}`;
}

/** Keeps a non-secret auth scheme word and redacts the credential after it. */
function redactAuthValue(raw: string): string {
  if (raw.startsWith('\\"')) {
    const closed = raw.length >= 4 && raw.endsWith('\\"');
    const inner = closed ? raw.slice(2, -2) : raw.slice(2);
    const scheme = /^([A-Za-z][A-Za-z0-9._+-]*)[ \t]+/.exec(inner);
    const kept = scheme ? `${scheme[1]} ` : '';
    return `\\"${kept}${REDACTED}${closed ? '\\"' : ''}`;
  }
  const quote = raw.startsWith('"') || raw.startsWith("'") ? raw[0] : '';
  const closed = Boolean(quote && raw.length >= 2 && raw.endsWith(quote));
  const inner = quote ? (closed ? raw.slice(1, -1) : raw.slice(1)) : raw;
  const scheme = /^([A-Za-z][A-Za-z0-9._+-]*)[ \t]+/.exec(inner);
  const kept = scheme ? `${scheme[1]} ` : '';
  return `${quote}${kept}${REDACTED}${closed ? quote : ''}`;
}

/**
 * Best-effort sanitizer for structured and recognized credential shapes
 * (headers, cookies, URL userinfo, query secrets, JSON/env assignments, PEM
 * private keys, JWTs, and common provider token prefixes).
 *
 * Credential NAMES are matched by class, not by an endless spelling list. Three
 * rules compose: the explicit name list, the `<prefix>_<suffix>` compound rule,
 * and a WHOLE-SEGMENT mirror of this repo's own authority
 * (`scripts/verify-pr-bwrap-host.mjs` `SECRET_ENV_NAME_RE`). The mirror applies
 * that authority's `(?:^|_)WORD(?:_|$)` test, so a credential word may be the
 * entire name or any underscore-delimited segment with any number of prefix
 * segments: `JWT`, `MY_APP_JWT`, `CI_BOT_PAT`, `SERVICE_APP_CREDENTIAL`,
 * `FOO_BAR_CREDENTIAL`, `…_AUTH`, `…_KEY`, plus the authority's separator-less
 * exceptions (`PGPASSWORD`, `MYSQL_PWD`) and its whole-connection-string names
 * (`DATABASE_URL`, `REDIS_URI`, `MONGO_URL`, …).
 *
 * Scope of the mirror: every assignment spelling. `NAME=value`, `NAME: value`
 * and `{"NAME":"value"}` are the same env assignment, so all three redact
 * identically. Two authority details are mirrored exactly: a plural credential
 * word is not a whole segment (`TOKENS_LIMIT`, `CREDENTIALS_SUPPORTED` stay
 * readable), and `AUTH`/`KEY` qualify only at the END of a name
 * (`SORT_KEY_PREFIX` stays readable). The deliberate cost is that a colon-form
 * key the authority marks secret (`pass: 12`, `AUTH_SOCK: /tmp/daemon.sock`) is
 * redacted too; every label this module's own formatter emits was measured
 * byte-identical, so no diagnostic field is lost.
 *
 * Residual boundary: a secret carried under a name that is not a credential word
 * at all (or in unmarked free-form prose) cannot be detected heuristically. The
 * alternative — dropping issue message bodies entirely — would remove the
 * diagnostic text this export exists to share, so the body is kept and sanitized
 * by shape instead.
 */
export function redactDiagnosticText(value: string): string {
  return (
    value
      .replace(PEM_PRIVATE_KEY_RE, REDACTED)
      // Userinfo is secret under any URL scheme (redis://, postgres://, …).
      .replace(
        /\b([a-z][a-z0-9+.-]{0,31}:\/\/)(?:[^/\s@]+@)+/gi,
        `$1${REDACTED}@`,
      )
      .replace(
        /https?:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/gi,
        `https://hooks.slack.com/services/${REDACTED}`,
      )
      .replace(
        COOKIE_ASSIGNMENT_RE,
        (_m, quote: string, key: string, sep: string, raw: string) =>
          `${quote}${key}${quote}${sep}${redactValue(raw)}`,
      )
      .replace(
        AUTH_SCHEME_LINE_RE,
        (_m, quote: string, key: string, sep: string, scheme: string) =>
          `${quote}${key}${quote}${sep}${scheme} ${REDACTED}`,
      )
      .replace(
        AUTH_ASSIGNMENT_RE,
        (
          match,
          quote: string,
          key: string,
          sep: string,
          inlineScheme: string | undefined,
          foldedScheme: string | undefined,
          foldedGap: string | undefined,
          unlistedFoldScheme: string | undefined,
          unlistedFoldGap: string | undefined,
          raw: string,
          offset: number,
          whole: string,
        ) => {
          const scheme = inlineScheme ?? foldedScheme;
          // The prose guard applies to BOTH fold branches of a HEADER (`Key:`):
          // a continuation that begins with prose ("…\n  processing request") is
          // a wrapped log line, not a credential. It must NOT apply to an
          // assignment-separated fold (`AUTHORIZATION=abcdef\n rest of dump`):
          // there the "scheme" slot holds the credential itself, so bailing out
          // would reinstate it verbatim.
          const foldGap = foldedGap ?? unlistedFoldGap;
          const foldScheme = foldedScheme ?? unlistedFoldScheme;
          const quoted =
            raw.startsWith('"') || raw.startsWith("'") || raw.startsWith('\\"');
          if (foldScheme && foldGap && !quoted && !sep.includes('=')) {
            const rest = whole
              .slice(offset + match.length)
              .split(/\r?\n/, 1)[0];
            const indented = /\n[ \t]+/.test(foldGap);
            if (
              /:/.test(raw) ||
              (/^\s+\S/.test(rest) && (!indented || /^[a-z]+$/.test(raw)))
            ) {
              return match;
            }
          }
          return `${quote}${key}${quote}${sep}${scheme ? `${scheme} ` : ''}${redactAuthValue(raw)}`;
        },
      )
      .replace(STRUCTURED_AUTH_CLAUSE_RE, (clause) =>
        clause.replace(
          AUTH_TRAILING_PARAM_RE,
          (_m, key: string, sep: string, raw: string) =>
            `${key}${sep}${redactValue(raw)}`,
        ),
      )
      // Bare prose tokens must look like credentials: an English word after
      // "Basic"/"Bearer" ("Basic authentication failed") is not a secret.
      .replace(
        /\b(bearer|basic)[ \t]+(?!\[REDACTED\])([A-Za-z0-9._~+/=-]{6,})/gi,
        (match, scheme: string, token: string) =>
          /\d/.test(token) || token.length >= 20
            ? `${scheme} ${REDACTED}`
            : match,
      )
      .replace(
        /((?:[?&]|%3f|%26)(?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|api[_-]?secret|client[_-]?secret|client[_-]?token|signing[_-]?secret|auth[_-]?token|session[_-]?token|session[_-]?id|token|secret|password|passwd|auth|key|sig|signature|x-amz-signature|x-goog-signature|x-amz-security-token)(?:=|%3d))(?!\[REDACTED\])((?:(?!%26)[^&\s'"#])+)/gi,
        `$1${REDACTED}`,
      )
      .replace(
        SECRET_ASSIGNMENT_RE,
        (_m, quote: string, key: string, sep: string, raw: string) =>
          `${quote}${key}${quote}${sep}${redactValue(raw)}`,
      )
      .replace(
        SECRET_ENV_ASSIGNMENT_RE,
        (_m, quote: string, key: string, sep: string, raw: string) =>
          `${quote}${key}${quote}${sep}${redactValue(raw)}`,
      )
      .replace(
        /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
        REDACTED,
      )
  );
}

// Deliberate divergence from `daemon-status-format.ts` (the dialog renderers):
// the clipboard uses IEC byte units (MiB/GiB vs the cards' decimal MB/GB) and
// uptime-style durations, because a pasted report must stand alone without the
// card labels providing the unit semantics. Do not "unify" the numbers on one
// side only — changing either is a formatting decision for both surfaces.

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(1)} KiB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib.toFixed(1)} MiB`;
  return `${(mib / 1024).toFixed(2)} GiB`;
}

function formatNullableLimit(value: number | null | undefined): string {
  if (value === undefined) return 'n/a';
  return value === null ? 'unlimited' : String(value);
}

function formatPerfExportMs(ms: number): string {
  if (!Number.isFinite(ms)) return 'n/a';
  const clamped = Math.max(0, ms);
  if (clamped === 0) return '0ms';
  if (clamped < 10) return `${clamped.toFixed(1)}ms`;
  return `${Math.round(clamped)}ms`;
}

// Shared comparator with the dialog's overload-source block so the clipboard
// cannot disagree with the on-screen cards on NaN/tie timestamps. The caller
// passes the raw summary report plus its poll-error flag — the same two inputs
// the dialog arbitrates with — because a failed summary poll must fall back to
// the last coherent full report instead of pasting the retained summary.
function pickFresherReport(
  report: DaemonStatusReport,
  fullReport: DaemonStatusReport | undefined,
  summaryErrored: boolean,
): DaemonStatusReport {
  if (!fullReport) return report;
  return isFullReportFresher(
    Date.parse(report.generatedAt),
    Date.parse(fullReport.generatedAt),
    summaryErrored,
  )
    ? fullReport
    : report;
}

/**
 * Formats a complete, credential-redacted plain-text diagnostics summary from
 * the currently loaded summary and full daemon status reports.
 */
export function formatDaemonDiagnosticsSummary({
  report,
  fullReport,
  effectiveStatus,
  issues,
  overloadHint,
  summaryErrored = false,
  managedLocalOps,
  managedLocalOpsError,
}: DaemonDiagnosticsExportInput): string {
  const { daemon, runtime, security, limits } = report;
  // Live fields must come from whichever report is newer, not from the full
  // report just because it exists — a degraded log writer shows up in the 5 s
  // summary long before the cached full report is refetched.
  const fresherReport = pickFresherReport(report, fullReport, summaryErrored);
  const fresherDaemon = fresherReport.daemon;
  const lines: string[] = [
    'Qwen Code Daemon Diagnostics',
    `Generated at: ${report.generatedAt}`,
  ];

  if (fullReport && fullReport.generatedAt !== report.generatedAt) {
    lines.push(`Full report at: ${fullReport.generatedAt}`);
  }

  // `report` is the full-report fallback when no summary payload ever arrived;
  // labelling that status `summary=` would assert a reading never fetched.
  const summaryLabel =
    report.detail === 'summary'
      ? `summary=${report.status}`
      : 'summary unavailable';
  const rawStatusNote =
    report.status !== effectiveStatus ||
    (fullReport && fullReport.status !== effectiveStatus)
      ? ` (${summaryLabel}${fullReport ? `, full=${fullReport.status}` : ''})`
      : '';
  lines.push(
    `Status: ${effectiveStatus}${rawStatusNote}`,
    `Version: ${daemon.qwenCodeVersion ?? 'unknown'}`,
    `PID: ${daemon.pid} | Mode: ${daemon.mode} | Uptime: ${formatDurationMs(daemon.uptimeMs)}`,
    `Workspace: ${redactDiagnosticText(daemon.workspaceCwd)}`,
  );

  if (daemon.daemonId || daemon.runId) {
    const ids = [
      daemon.daemonId ? `daemonId=${daemon.daemonId}` : null,
      daemon.runId ? `runId=${daemon.runId}` : null,
    ]
      .filter(Boolean)
      .join(', ');
    lines.push(`Identity: ${ids}`);
  }

  const logMode = fresherDaemon.logMode;
  const logHealth = fresherDaemon.logHealth;
  if (logMode || logHealth) {
    const logParts = [
      logMode ? `mode=${logMode}` : null,
      logHealth ? `health=${logHealth}` : null,
      fresherDaemon.logDroppedRecords !== undefined
        ? `droppedRecords=${fresherDaemon.logDroppedRecords}`
        : null,
      fresherDaemon.logIssues && fresherDaemon.logIssues.length > 0
        ? `issues=${fresherDaemon.logIssues.join(',')}`
        : null,
    ].filter(Boolean);
    lines.push(`Logging: ${logParts.join(', ')}`);
  }

  // Issues
  lines.push('', `Issues (${issues.length}):`);
  if (issues.length === 0) {
    lines.push('  none');
  } else {
    for (const issue of issues) {
      const section = issue.section ? ` (${issue.section})` : '';
      lines.push(
        `  - [${issue.severity}] ${issue.code}${section}: ${redactDiagnosticText(issue.message)}`,
      );
    }
  }

  // Runtime
  lines.push('', 'Runtime:');
  lines.push(
    `  Sessions: active=${runtime.sessions.active}, pendingPermissions=${runtime.permissions.pending} (policy=${runtime.permissions.policy})`,
  );
  if (runtime.activity) {
    const idle =
      runtime.activity.idleSinceMs !== null
        ? formatDurationMs(runtime.activity.idleSinceMs)
        : 'none';
    lines.push(
      `  Activity: activePrompts=${runtime.activity.activePrompts}, pendingPrompts=${runtime.activity.pendingPrompts ?? 0}, queuedPrompts=${runtime.activity.queuedPrompts ?? 0}, idle=${idle}`,
    );
  }
  lines.push(
    `  ACP channel: ${runtime.channel.live ? 'live' : 'down'}${runtime.loading ? ' (runtime starting)' : ''}`,
  );
  const quarantinedChannels = runtime.channel.quarantined ?? [];
  const quarantinedCount =
    runtime.channel.quarantinedCount ?? quarantinedChannels.length;
  if (quarantinedCount > 0 || quarantinedChannels.length > 0) {
    lines.push(`  ACP quarantine: count=${quarantinedCount}`);
    for (const entry of quarantinedChannels) {
      const where = entry.internal
        ? 'internal'
        : redactDiagnosticText(entry.workspaceCwd ?? 'unknown');
      lines.push(
        `    - channel=${redactDiagnosticText(entry.channelId)} workspace=${where} reason=${redactDiagnosticText(entry.reason)} exitUnverified=${entry.exitUnverified ? 'yes' : 'no'} drainDeadlineAt=${entry.drainDeadlineAt ?? 'none'}${entry.executionEngine ? ` engine=${redactDiagnosticText(entry.executionEngine)}` : ''}`,
      );
    }
  }
  if (runtime.sessions.admissionInFlight !== undefined) {
    lines.push(`  Admissions in flight: ${runtime.sessions.admissionInFlight}`);
  }
  if (runtime.error) {
    lines.push(`  Runtime error: ${redactDiagnosticText(runtime.error)}`);
  }
  if (runtime.channelWorker) {
    const cw = runtime.channelWorker;
    const cwParts = [
      `state=${cw.state}`,
      `enabled=${cw.enabled ? 'yes' : 'no'}`,
      cw.channels.length > 0 ? `channels=${cw.channels.join(',')}` : null,
      cw.restartCount !== undefined ? `restarts=${cw.restartCount}` : null,
      cw.error ? `error=${redactDiagnosticText(cw.error)}` : null,
    ].filter(Boolean);
    lines.push(`  Channel worker: ${cwParts.join(', ')}`);
  }
  if (runtime.channelWorkers && runtime.channelWorkers.length > 0) {
    lines.push(
      `  Workspace channel workers: ${runtime.channelWorkers.length} group(s)`,
    );
  }
  if (runtime.nativeScanner) {
    const ns = runtime.nativeScanner;
    const nsParts = [
      `available=${ns.available ? 'yes' : 'no'}`,
      `disabled=${ns.disabled ? 'yes' : 'no'}`,
      `shipped=${ns.sessionScanShipped ? 'yes' : 'no'}`,
      ns.retired ? `retired=${ns.retiredReason ?? 'yes'}` : null,
    ].filter(Boolean);
    lines.push(`  Native scanner: ${nsParts.join(', ')}`);
  }

  const cleanup = fresherReport.runtime.cleanup ?? runtime.cleanup;
  if (cleanup) {
    lines.push(
      `  Cleanup: enabled=${cleanup.enabled ? 'yes' : 'no'}, running=${cleanup.running ? 'yes' : 'no'}, intervalMs=${cleanup.intervalMs}`,
    );
    if (cleanup.lastRun) {
      const run = cleanup.lastRun;
      lines.push(
        `  Cleanup last run: reason=${run.reason} | finished=${run.finishedAt} | duration=${formatDurationMs(run.durationMs)} | removed=${run.totalRemoved} | reclaimed=${formatBytes(run.totalReclaimedBytes)} | errors=${run.totalErrors}`,
      );
    } else {
      lines.push('  Cleanup last run: none');
    }
  }

  // Load admission
  lines.push('', 'Load admission:');
  const metricsSource = fresherReport;
  const la = metricsSource.runtime.loadAdmission ?? runtime.loadAdmission;
  if (la) {
    const state = !la.enabled
      ? 'disabled'
      : la.overloaded
        ? 'overloaded'
        : 'ok';
    // sampledAtMs === 0 means no tick has completed: the zeroed ratio/lag are
    // placeholders, not a measured idle host.
    lines.push(
      la.sampledAtMs > 0
        ? `  State: ${state} | reason=${la.reason ?? 'none'} | loadRatio=${la.loadRatio.toFixed(2)} | eventLoopLagP99Ms=${Math.round(la.eventLoopLagP99Ms)} ms`
        : `  State: ${state} | not yet sampled`,
    );
    // sampledAtMs === 0 is the "no tick yet" sentinel, not epoch-0: printing
    // the zeros as measured readings would read as a healthy idle daemon.
    lines.push(
      la.sampledAtMs > 0
        ? `  Sampled at: ${new Date(la.sampledAtMs).toISOString()}`
        : '  Sampled at: not yet sampled',
    );
    if (la.thresholds) {
      const th = la.thresholds;
      // `cpu_load` fires on the corroboration lag gate, which is distinct from
      // (and far below) the standalone event-loop-lag gate.
      lines.push(
        `  Thresholds: loadEnter=${th.loadRatioEnter}, loadExit=${th.loadRatioExit}, loadCorroborationLagEnter=${th.loadCorroborationEnterMs} ms, loadCorroborationLagExit=${th.loadCorroborationExitMs} ms, lagEnter=${th.eventLoopLagEnterMs} ms, lagExit=${th.eventLoopLagExitMs} ms, sustain=${th.sustainSamples}x${Math.round(th.sampleIntervalMs / 1000)}s`,
      );
    }
  } else {
    lines.push('  not reported');
  }
  if (overloadHint) {
    lines.push(`  Hint: ${redactDiagnosticText(overloadHint)}`);
  }

  // Memory
  lines.push('', 'Memory:');
  const hostMemory = metricsSource.runtime.hostMemory ?? runtime.hostMemory;
  if (!hostMemory) {
    lines.push('  System memory: not reported');
  } else if (!hostMemory.enabled) {
    lines.push('  System memory: disabled');
  } else if (hostMemory.sampledAtMs <= 0) {
    lines.push('  System memory: not yet sampled');
  } else if (hostMemory.scope === 'daemon_tree') {
    // `daemon_tree` figures are the daemon tree's RSS against a budget or host
    // total, not host capacity; never print the ratio/available host claims.
    lines.push(
      `  System memory (${hostMemory.scope}/${hostMemory.source}): level=${hostMemory.level}, treeRss=${formatBytes(hostMemory.usedBytes)}, denominator=${formatBytes(hostMemory.totalBytes)}`,
    );
  } else {
    lines.push(
      `  System memory (${hostMemory.scope}/${hostMemory.source}): level=${hostMemory.level}, used=${formatBytes(hostMemory.usedBytes)} / ${formatBytes(hostMemory.totalBytes)} (${Math.round(hostMemory.usedRatio * 100)}%), available=${formatBytes(hostMemory.availableBytes)}`,
    );
  }
  const processMemory = metricsSource.runtime.process ?? runtime.process;
  lines.push(
    `  Process: rss=${formatBytes(processMemory.rss)}, heapUsed=${formatBytes(processMemory.heapUsed)}, heapTotal=${formatBytes(processMemory.heapTotal)}${processMemory.external !== undefined ? `, external=${formatBytes(processMemory.external)}` : ''}`,
  );
  const runtimeMemory = metricsSource.runtime.memory ?? runtime.memory;
  if (runtimeMemory) {
    const mem = runtimeMemory;
    const memParts = [
      `registeredWorkspaces=${mem.registeredWorkspaces}`,
      `activeAcpChildren=${mem.activeAcpChildren}`,
      mem.committedAcpChildren !== undefined &&
      mem.committedAcpChildren !== null
        ? `committedAcpChildren=${mem.committedAcpChildren}`
        : null,
      mem.pressure
        ? `pressure=${mem.pressure.level} (mode=${mem.pressure.mode}, source=${mem.pressure.source}, ratio=${mem.pressure.ratio.toFixed(2)})`
        : null,
    ].filter(Boolean);
    lines.push(`  Runtime memory: ${memParts.join(', ')}`);
    if (mem.children) {
      lines.push(
        `  Children RSS: ${formatBytes(mem.children.rssBytes)} (sampled=${mem.children.sampled}/${mem.activeAcpChildren})`,
      );
    }
    if (mem.treePressure) {
      const tp = mem.treePressure;
      const ratioText =
        tp.source === 'unknown' ? 'ratio=n/a' : `ratio=${tp.ratio.toFixed(2)}`;
      const coverageText = tp.coverageComplete
        ? `sampled=${tp.childrenSampled}/${tp.activeAcpChildren}, coverage=complete`
        : `sampled=${tp.childrenSampled}/${tp.activeAcpChildren}, coverage=partial`;
      lines.push(
        `  Tree pressure: level=${tp.level} (source=${tp.source}, ${ratioText}, treeRss=${formatBytes(tp.treeRssBytes)}, rootRss=${formatBytes(tp.rootRssBytes)}, childrenRss=${formatBytes(tp.childrenRssBytes)}, available=${formatBytes(tp.availableBytes)}, availableSource=${tp.availableMemorySource}, ${coverageText})`,
      );
    }
  }
  if (limits.memory) {
    lines.push(
      `  Budget: effective=${limits.memory.effectiveBudgetMb} MB, configured=${limits.memory.configuredBudgetMb} MB (${limits.memory.budgetSource}), available=${limits.memory.availableMemoryMb} MB (${limits.memory.availableMemorySource}), enforced=${limits.memory.enforced ? 'yes' : 'no'}`,
    );
  }

  const diskSpace = metricsSource.runtime.diskSpace ?? runtime.diskSpace;
  if (diskSpace) {
    lines.push('', 'Disk space:');
    if (!diskSpace.enabled) {
      lines.push('  disabled');
    } else {
      // One authority for "how current is this snapshot": the same classifier
      // the card renders from decides pending too, so a change to its pending
      // predicate cannot leave this export classifying the snapshot differently.
      const { state, tickAtMs } = getDiskFreshness(diskSpace);
      if (state.kind === 'pending') {
        // The monitor publishes `level: 'ok', mounts: []` before its first sample
        // lands; that is not a measured host with no mounts. A monitor broken
        // since boot still reports its attempts, so it cannot read like a fresh one.
        lines.push(
          state.attempt
            ? `  Level: not yet sampled (${ENGLISH_FRESHNESS_LABELS.lastAttempt(state.attempt)})`
            : '  Level: not yet sampled',
        );
      } else {
        // A tick that carried every device must not export as a freshly sampled
        // one, and a host that never completed a sample keeps its partial
        // qualifier when it stalls.
        const partialSuffix = diskFreshnessSuffix(state);
        lines.push(
          `  Level: ${diskSpace.level} | mounts=${diskSpace.mounts.length}${partialSuffix}`,
        );
        for (const mount of diskSpace.mounts.slice(0, 6)) {
          const freeText =
            mount.freeBytes !== null && mount.totalBytes !== null
              ? `${formatBytes(mount.freeBytes)} / ${formatBytes(mount.totalBytes)}`
              : 'n/a';
          // A mount flagged `inodes` / `both` trips on inode exhaustion, so the
          // byte figures alone do not explain the warning.
          const inodeAge = formatDiskInodeAgeClause(mount);
          const inodeText =
            mount.freeInodes !== null &&
            mount.totalInodes !== null &&
            mount.freeInodeRatio !== null
              ? `, inodes=${mount.freeInodes}/${mount.totalInodes} (${(mount.freeInodeRatio * 100).toFixed(1)}%)${inodeAge}`
              : '';
          const carriedAge = formatDiskCarriedAgeClause(mount, tickAtMs);
          lines.push(
            `  - ${redactDiagnosticText(mount.probePath)} [${mount.level}]${carriedAge}: free=${freeText}${inodeText}${mount.reason ? ` (${mount.reason})` : ''}`,
          );
        }
      }
    }
  }

  // Transport & rate limits
  lines.push('', 'Transport:');
  const acp = runtime.transport.acp;
  lines.push(
    `  REST SSE active: ${runtime.transport.restSseActive}${runtime.transport.streamOccupancy ? ` | Stream occupancy: ${runtime.transport.streamOccupancy.total}/${formatNullableLimit(limits.maxSseConnections)}` : ''}`,
  );
  lines.push(
    `  ACP: enabled=${acp.enabled ? 'yes' : 'no'}, connections=${acp.connections}, sessionStreams=${acp.sessionStreams}, sseStreams=${acp.sseStreams}, wsStreams=${acp.wsStreams}, pendingClientRequests=${acp.pendingClientRequests}`,
  );
  if (acp.preAttach) {
    lines.push(
      `  ACP pre-attach: usedFrames=${acp.preAttach.usedFrames}, usedBytes=${acp.preAttach.usedBytes}, highWaterFrames=${acp.preAttach.highWaterFrames}, highWaterBytes=${acp.preAttach.highWaterBytes}, guardFailures=${acp.preAttach.guardFailures}`,
    );
  }
  const rejected = Object.entries(runtime.rateLimit.rejectedSinceStart)
    .map(([tier, count]) => `${tier}=${count}`)
    .join(', ');
  lines.push(
    `  Rate limit: enabled=${runtime.rateLimit.enabled ? 'yes' : 'no'}${rejected ? ` (rejected: ${rejected})` : ''}`,
  );

  // Instantaneous runtime performance counters
  const perf = metricsSource.runtime.perf ?? runtime.perf;
  if (perf) {
    lines.push('', 'Performance:');
    const el = perf.eventLoop;
    lines.push(
      `  Event loop lag: p50=${formatPerfExportMs(el.p50Ms)}, p99=${formatPerfExportMs(el.p99Ms)}, max=${formatPerfExportMs(el.maxMs)}, mean=${formatPerfExportMs(el.meanMs)}`,
    );
    if (perf.promptQueueWait) {
      const pq = perf.promptQueueWait;
      const lastText =
        pq.lastMs === null ? 'none' : formatPerfExportMs(pq.lastMs);
      lines.push(
        `  Prompt queue wait: count=${pq.count}, mean=${formatPerfExportMs(pq.meanMs)}, max=${formatPerfExportMs(pq.maxMs)}, last=${lastText}`,
      );
    }
    const inbound = perf.pipe.inbound;
    const outbound = perf.pipe.outbound;
    lines.push(
      `  ACP pipe inbound: count=${inbound.count}, total=${formatBytes(inbound.totalBytes)}, max=${formatBytes(inbound.maxBytes)}`,
    );
    lines.push(
      `  ACP pipe outbound: count=${outbound.count}, total=${formatBytes(outbound.totalBytes)}, max=${formatBytes(outbound.maxBytes)}`,
    );
  }

  // Slow routes
  const slowRoutes =
    metricsSource.runtime.metrics?.slowRoutes ?? runtime.metrics?.slowRoutes;
  lines.push('', 'Slow routes (recent 60s):');
  if (slowRoutes === undefined) {
    lines.push('  not reported');
  } else if (slowRoutes.length === 0) {
    lines.push('  none (>= 250 ms)');
  } else {
    for (const entry of slowRoutes.slice(0, 10)) {
      lines.push(
        `  - ${redactDiagnosticText(entry.route)} | count=${entry.count} slow=${entry.slowCount} max=${Math.round(entry.maxMs)}ms avg=${Math.round(entry.avgMs)}ms`,
      );
    }
  }

  // Security & limits overview (booleans/counts only — never emits credentials)
  lines.push('', 'Security & limits:');
  lines.push(
    `  Security: tokenConfigured=${security.tokenConfigured ? 'yes' : 'no'}, requireAuth=${security.requireAuth ? 'yes' : 'no'}, loopbackBind=${security.loopbackBind ? 'yes' : 'no'}, allowOriginMode=${security.allowOriginMode}, sessionShellCommand=${security.sessionShellCommandEnabled ? 'yes' : 'no'}`,
  );
  lines.push(
    `  Limits: maxSessions=${formatNullableLimit(limits.maxSessions)}, maxTotalSessions=${formatNullableLimit(limits.maxTotalSessions)}, maxSessionsPerChild=${formatNullableLimit(limits.maxSessionsPerChild)}, maxConnections=${formatNullableLimit(limits.listenerMaxConnections)}, maxSseConnections=${formatNullableLimit(limits.maxSseConnections)}, promptDeadlineMs=${formatNullableLimit(limits.promptDeadlineMs)}, sessionIdleTimeoutMs=${limits.sessionIdleTimeoutMs}`,
  );

  // Full diagnostics overview
  lines.push('', 'Full diagnostics:');
  if (!fullReport?.full) {
    lines.push('  not loaded');
  } else {
    const full = fullReport.full;
    lines.push(
      `  Sessions (${full.sessions.length}), ACP connections (${full.acpConnections.length}), Auth pendingDeviceFlows=${full.auth.pendingDeviceFlowCount}`,
    );
    if (full.workspaceTarget) {
      lines.push(
        `  Workspace target: id=${redactDiagnosticText(full.workspaceTarget.id)}, cwd=${redactDiagnosticText(full.workspaceTarget.cwd)}, primary=${full.workspaceTarget.primary ? 'yes' : 'no'}${full.workspaceTarget.displayName ? `, displayName=${redactDiagnosticText(full.workspaceTarget.displayName)}` : ''}`,
      );
    }
    if (full.acpMounts) {
      lines.push(`  ACP mounts (${full.acpMounts.length}):`);
      for (const mount of full.acpMounts) {
        lines.push(
          `    - workspace=${redactDiagnosticText(mount.workspaceId ?? 'unknown')} primary=${mount.primary ? 'yes' : 'no'} activeAcpChildren=${mount.activeAcpChildren ?? 'n/a'} connections=${mount.connectionCount} wsStreams=${mount.wsStreams} preAttachGuardFailures=${mount.preAttachGuardFailures}`,
        );
      }
    }
    const backlogConnections = full.acpConnections.filter(
      (connection) => connectionBacklogFrames(connection) > 0,
    );
    if (backlogConnections.length > 0) {
      lines.push(`  Buffered ACP connections (${backlogConnections.length}):`);
      for (const connection of backlogConnections.slice(0, 10)) {
        lines.push(
          `    - ${redactDiagnosticText(connection.connectionIdPrefix ?? connection.workspaceId ?? 'connection')} workspace=${redactDiagnosticText(connection.workspaceCwd ?? 'unknown')} bufferedConnectionFrames=${connection.bufferedConnectionFrames ?? 0} bufferedSessionFrames=${connection.bufferedSessionFrames ?? 0} pendingDeliveryFrames=${connection.pendingDeliveryFrames ?? 0}`,
        );
      }
    }
    for (const session of full.sessions.slice(0, 10)) {
      const name = session.displayName
        ? ` "${redactDiagnosticText(session.displayName)}"`
        : '';
      lines.push(
        `  - ${session.sessionId}${name}: activePrompt=${session.hasActivePrompt ? 'yes' : 'no'}, clients=${session.clientCount}, pendingPrompts=${session.pendingPromptCount}, pendingPermissions=${session.pendingPermissionCount}${session.currentModelId ? `, model=${session.currentModelId}` : ''}`,
      );
    }
    if (full.sessions.length > 10) {
      lines.push(`  ... and ${full.sessions.length - 10} more session(s)`);
    }
    const sections = Object.entries(full.workspace);
    if (sections.length > 0) {
      lines.push('  Workspace sections:');
      for (const [name, section] of sections) {
        const summaryPairs = section.summary
          ? Object.entries(section.summary)
              .filter(
                ([k, v]) =>
                  typeof v === 'boolean' ||
                  typeof v === 'number' ||
                  !SENSITIVE_SUMMARY_KEY_RE.test(k),
              )
              .map(([k, v]) =>
                typeof v === 'string'
                  ? `${k}=${redactDiagnosticText(v)}`
                  : `${k}=${String(v)}`,
              )
          : [];
        const detail = [
          `${section.status} (${Math.round(section.durationMs)}ms)`,
          summaryPairs.length > 0 ? summaryPairs.join(', ') : null,
          section.error
            ? `error=${redactDiagnosticText(section.error.message)}`
            : null,
        ]
          .filter(Boolean)
          .join(' — ');
        lines.push(`    - ${name}: ${detail}`);
      }
    }
  }

  lines.push(
    ...formatManagedLocalOpsExportLines(
      managedLocalOps,
      managedLocalOpsError,
      redactDiagnosticText,
    ),
  );

  return lines.join('\n');
}
