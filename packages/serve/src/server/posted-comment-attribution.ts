/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Marker-free authorship attribution for the bound PR comment watch
 * (docs/design/2026-11-08-bound-pr-comment-watch.md).
 *
 * A bound session must not receive a comment it posted itself, but GitHub
 * gives the channel one account identity for every local session, so the
 * comment's `user.login` cannot distinguish them. The only per-session,
 * marker-free evidence is the session transcript: a shell tool result that
 * CREATED a comment pairs the command with the returned comment id/URL.
 *
 * This module extracts the set of comment identifiers a session posted from
 * its transcript tool calls and results. Only creations attribute; reads and
 * lists do not, so a session that merely inspected a comment still receives
 * the event. Identifiers are canonical: `ic:<id>` for conversation (issue)
 * comments, `rc:<id>` for inline pull-request review comments.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import {
  createSessionScanInactivityWatchdog,
  recordSessionScannerOutcome,
  resolveSessionScanner,
  retireSessionScannerBinary,
  SESSION_SCAN_INACTIVITY_TIMEOUT_MS,
} from '@qwen-code/qwen-code-core/services/session-scanner.js';
import {
  isSessionScannerWorkerEnabled,
  runSessionScannerWorker,
} from '@qwen-code/qwen-code-core/services/session-scanner-worker.js';
import { getSessionTranscriptMaxLineBytes } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { SHELL_OUTPUT_UNTRUSTED_FRAMING_PREFIXES } from '@qwen-code/qwen-code-core/tools/shell-output-framing.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

/** Canonical identifier for a conversation (issue) comment. */
export function issueCommentKey(id: string | number): string {
  return `ic:${id}`;
}

/** Canonical identifier for an inline pull-request review comment. */
export function reviewCommentKey(id: string | number): string {
  return `rc:${id}`;
}

const SHELL_TOOL_NAMES = new Set(['run_shell_command', 'shell']);

/**
 * A shell result opens with the shell tool's untrusted-content framing
 * (#17318), and its block follows the command line when the result carries
 * one. Nothing else may come ahead of the block — an anchor at a known offset
 * is what keeps command OUTPUT from supplying a transcript of its own
 * (#17325). Results recorded before the command line moved behind the
 * framing put it first, and results recorded before the framing have none,
 * so every shape is read, and so is the framing of every release: a
 * transcript keeps the copy its release wrote.
 */
const FRAMINGS = SHELL_OUTPUT_UNTRUSTED_FRAMING_PREFIXES.map((prefix) => ({
  /** Opens the block. */
  prefix,
  /** As a legacy echo carries the framing: after the command's last line. */
  afterCommand: `\n${prefix.slice(0, -1)}`,
}));

function unframed(block: string): string {
  for (const { prefix } of FRAMINGS) {
    if (block.startsWith(prefix)) return block.slice(prefix.length);
  }
  return block;
}

/**
 * A comment subcommand must sit at the COMMAND position (optionally behind a
 * wrapper or environment assignment), not merely appear as a substring: a shell
 * comment `… # gh pr comment` or an unquoted `grep gh pr comment …` is a read.
 * Reads/lists never match, so inspecting a comment never suppresses its
 * delivery. Review bodies (`gh pr review`, `pulls/<n>/reviews`) are out of scope
 * — the watch does not deliver them — and a review-object id lives in a
 * different id table than inline review comments, so they are not recognized.
 */
const SUBCOMMAND_STAGE_START =
  /^\s*(?:(?:env|time|nohup|command|sudo)\s+(?:(?:-[A-Za-z][A-Za-z-]*(?:\s+(?!gh\b)[^\s]+)?|[A-Za-z_][A-Za-z0-9_]*=[^\s]*)\s+)*|[A-Za-z_][A-Za-z0-9_]*=(?:\$\(|`)\s*|[A-Za-z_][A-Za-z0-9_]*=[^\s]*\s+)*gh\s+(?:pr|issue)\s+comment\b/;

/**
 * Leads a `gh`/`curl` invocation (read or write), with the same wrapper /
 * assignment prefixes the creation recognition accepts (so `env -u VAR gh api`
 * counts too). Used to count the API commands in a chain: a second one means the
 * comment-shaped output cannot be proven to be the creation's.
 */
const API_COMMAND_LEAD =
  /^\s*(?:(?:env|time|nohup|command|sudo)\s+(?:(?:-[A-Za-z][A-Za-z-]*(?:\s+(?!gh\b)[^\s]+)?|[A-Za-z_][A-Za-z0-9_]*=[^\s]*)\s+)*|[A-Za-z_][A-Za-z0-9_]*=(?:\$\(|`)\s*|[A-Za-z_][A-Za-z0-9_]*=[^\s]*\s+)*(?:gh|curl)\b/;

const PATH_PATTERNS: readonly RegExp[] = [
  // gh api / curl writing to a comments collection.
  /\bgh\s+api\b[\s\S]*?\b(?:issues|pulls)\/\d+\/comments\b[\s\S]*?(?:-X\s+POST|--method\s+POST|-f\s|--field\s|-F\s|--raw-field\s|--input\s)/,
  // gh api can put the write flags before the collection path too
  // (`gh api --method POST --input p.json repos/o/r/issues/5/comments`).
  /\bgh\s+api\b[\s\S]*?(?:-X\s+POST|--method\s+POST|-f\s|--field\s|-F\s|--raw-field\s|--input\s)[\s\S]*?\b(?:issues|pulls)\/\d+\/comments\b/,
  /\bcurl\b[\s\S]*?\brepos\/[^/\s]+\/[^/\s]+\/(?:issues|pulls)\/\d+\/comments\b[\s\S]*?(?:-X\s+POST|--request\s+POST|-d\s|--data\b)/,
  // curl commonly puts the write flags before the URL.
  /\bcurl\b[\s\S]*?(?:-X\s+POST|--request\s+POST|-d\s|--data\b)[\s\S]*?\brepos\/[^/\s]+\/[^/\s]+\/(?:issues|pulls)\/\d+\/comments\b/,
];

/**
 * An explicit GET is a read even when field flags are present: `gh api` sends
 * `-f`/`-F` values as query parameters on a GET, so
 * `gh api …/comments --method GET --paginate -F per_page=100` lists comments
 * and must never attribute them. Without this veto the field-flag creation
 * pattern matches and a session that only read comments is recorded as their
 * author, permanently withholding events it should receive.
 */
const EXPLICIT_GET_PATTERN = /(?:--method[=\s]+|--request[=\s]+|-X\s*)GET\b/i;

/**
 * A quoted GET method value (`--method "GET"`, `-X 'GET'`, `--request "GET"`) is
 * a real GET flag; unwrap it so the veto still sees it after quote-stripping. GET
 * text inside a quoted body (`-f body='--method GET'`) is not a flag and must not
 * veto a POST.
 */
const QUOTED_GET_VALUE_PATTERN =
  /(--method[=\s]+|--request[=\s]+|-X\s*)["']GET["']/gi;

/**
 * Drop quoted spans so a creation subcommand or write flag inside a quoted
 * argument is not mistaken for the real command: `grep 'gh pr comment' …` is a
 * read, and `--jq '.[] | .id'` must not fragment the pipeline split below.
 * Best-effort, consistent with attribution that fails open toward delivery.
 */
function stripQuotedSpans(command: string): string {
  return command.replace(
    /\\[\s\S]|\$'(?:\\[\s\S]|[^'\\])*'|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g,
    (span) => (span.startsWith('\\') ? span : span[0] === '"' ? '""' : "''"),
  );
}

type ShellQuote = "'" | '"' | "$'";

function shellQuoteAt(text: string, index: number): ShellQuote | null {
  if (text.startsWith("$'", index)) return "$'";
  const char = text[index];
  return char === "'" || char === '"' ? char : null;
}

/**
 * Drop a trailing shell comment: an unquoted `#` at the start of a word begins
 * a comment, so `gh api …/comments --jq … # gh pr comment` is a read, not a
 * creation. A `#` inside quotes (a body) or inside a word (`foo#bar`, a URL
 * fragment) is not a comment. Best-effort, like the quote handling.
 */
function stripShellComment(segment: string): string {
  let quote: ShellQuote | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (ch === '\\' && quote !== "'") {
      i++;
      continue;
    }
    if (quote !== null) {
      if (ch === quote.at(-1)) quote = null;
      continue;
    }
    quote = shellQuoteAt(segment, i);
    if (quote !== null) {
      i += quote.length - 1;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(segment[i - 1]!))) {
      return segment.slice(0, i);
    }
  }
  return segment;
}

/**
 * Whether position `i` sits at an unescaped shell word boundary, where a `#`
 * would begin a comment. The preceding character must be whitespace or a
 * separator, and must not itself be escaped: in `tee review\ #1.md` the space
 * is escaped (odd number of preceding backslashes), so `#1.md` stays part of
 * the filename word and is not a comment.
 */
function isUnescapedWordBoundary(command: string, i: number): boolean {
  if (i === 0) return true;
  const prev = command[i - 1]!;
  if (!/[\s;|&]/.test(prev)) return false;
  let backslashes = 0;
  let k = i - 2;
  while (k >= 0 && command[k] === '\\') {
    backslashes++;
    k--;
  }
  return backslashes % 2 === 0;
}

const HEREDOC_WORD_BOUNDARY = /[ \t\n;|&<>()]/;

/**
 * Remove heredoc bodies before segmentation. A heredoc body is data written to
 * a file/stdin, not shell structure: a quote character in the body (e.g. the
 * apostrophe in `it's quoted`) must not open a shell quote that swallows the
 * creation command following the heredoc, and creation-shaped text inside the
 * body must not be scanned as a creation. Consume each `<<DELIM` / `<<-DELIM` /
 * `<<'DELIM'` / `<<"DELIM"` body up to its delimiter line, keeping the command
 * line that carries the redirection and the line boundary after it, so the next
 * command is segmented normally. A herestring (`<<<`) is not a heredoc. The
 * body is stripped only when its delimiter line is actually present. An open
 * heredoc or quote means the caller has not found a complete command boundary.
 */
function stripHeredocBodies(command: string): string | undefined {
  let result = '';
  let quote: ShellQuote | null = null;
  let arithmeticDepth = 0;
  const pending: Array<{
    delimiter: string;
    stripTabs: boolean;
    quoted: boolean;
  }> = [];
  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    if (ch === '\\' && quote !== "'") {
      if (i + 1 === command.length) return undefined;
      if (command[i + 1] === '\n') {
        i += 2;
        continue;
      }
      result += command.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (quote !== null) {
      result += ch;
      if (ch === quote.at(-1)) quote = null;
      i++;
      continue;
    }
    quote = shellQuoteAt(command, i);
    if (quote !== null) {
      result += quote;
      i += quote.length;
      continue;
    }
    if (arithmeticDepth > 0 || command.startsWith('((', i)) {
      if (ch === '(') arithmeticDepth++;
      if (ch === ')') arithmeticDepth--;
      result += ch;
      i++;
      continue;
    }
    // A word-initial `#` begins a shell comment: copy it verbatim to the end of
    // the line WITHOUT interpreting a `<<` inside it as a heredoc. Otherwise a
    // comment such as `# Use <<'EOF' for the note` would start heredoc
    // consumption and, on finding a later real heredoc's delimiter line, delete
    // the commands in between (including a real read), corrupting the origin
    // check. Segmentation drops the comment itself later. The boundary must be
    // unescaped, so the `#` in `tee review\ #1.md` (part of the filename) does
    // not hide the real heredoc that follows it.
    if (ch === '#' && isUnescapedWordBoundary(result, result.length)) {
      while (i < command.length && command[i] !== '\n') {
        result += command[i];
        i++;
      }
      continue;
    }
    if (pending.length > 0 && ch === '\n') {
      result += ch;
      i++;
      for (const { delimiter, stripTabs, quoted } of pending) {
        let closed = false;
        let continued = '';
        while (i < command.length) {
          const end = command.indexOf('\n', i);
          const line = command.slice(i, end === -1 ? undefined : end);
          i = end === -1 ? command.length : end + 1;
          const logicalLine = continued + line;
          if (!quoted && end !== -1 && /(?:^|[^\\])(?:\\\\)*\\$/.test(line)) {
            continued = logicalLine.slice(0, -1);
            continue;
          }
          continued = '';
          if (
            (stripTabs ? logicalLine.replace(/^\t+/, '') : logicalLine) ===
            delimiter
          ) {
            closed = true;
            break;
          }
        }
        if (!closed) return undefined;
      }
      pending.length = 0;
      continue;
    }
    // A herestring (<<<) is not a heredoc; consume all three so the trailing
    // two are not re-read as a `<<` heredoc on the next iteration.
    if (ch === '<' && command[i + 1] === '<' && command[i + 2] === '<') {
      result += '<<<';
      i += 3;
      continue;
    }
    if (ch === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
      let j = i + 2;
      let stripTabs = false;
      if (command[j] === '-') {
        stripTabs = true;
        j++;
      }
      while (command[j] === ' ' || command[j] === '\t') j++;
      let delim = '';
      let quoted = false;
      const dq = command[j];
      if (dq === "'" || dq === '"') {
        quoted = true;
        j++;
        while (j < command.length && command[j] !== dq) {
          if (dq === '"' && command[j] === '\\') {
            const escaped = command[j + 1];
            if (escaped === '\n') {
              j += 2;
              continue;
            }
            if (
              escaped === '"' ||
              escaped === '\\' ||
              escaped === '$' ||
              escaped === '`'
            ) {
              delim += escaped;
              j += 2;
              continue;
            }
          }
          delim += command[j];
          j++;
        }
        if (j === command.length) return undefined;
        j++;
        if (j < command.length && !HEREDOC_WORD_BOUNDARY.test(command[j]!)) {
          return undefined;
        }
      } else {
        while (j < command.length && !HEREDOC_WORD_BOUNDARY.test(command[j]!)) {
          const char = command[j]!;
          if (char === "'" || char === '"') return undefined;
          if (char !== '\\') {
            delim += char;
            j++;
            continue;
          }

          const escaped = command[j + 1];
          if (escaped === undefined) return undefined;
          j += 2;
          if (escaped === '\n') continue;
          quoted = true;
          delim += escaped;
        }
      }
      if (delim === '' && dq !== "'" && dq !== '"') return undefined;
      pending.push({ delimiter: delim, stripTabs, quoted });
      result += command.slice(i, j);
      i = j;
      continue;
    }
    result += ch;
    i++;
  }
  return quote === null && arithmeticDepth === 0 && pending.length === 0
    ? result
    : undefined;
}

/**
 * Split a shell chain into pipeline stages on separators OUTSIDE quotes only.
 * A write flag must sit in the SAME stage as the collection path to count as a
 * creation: `gh api …/comments --jq … ; stat -f '%Sm' …` is a GET listing
 * followed by an unrelated `-f`, not a POST. Splitting inside quotes would also
 * tear a read-only search such as `rg 'gh api|gh pr comment' …` into unbalanced
 * fragments and mistake the quoted `gh pr comment` for a real creation, so a
 * separator only ends a stage when no quote is open. A newline is a boundary
 * too. Heredoc bodies have already been stripped by the caller.
 */
function commandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: ShellQuote | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === '\\' && quote !== "'" && i + 1 < command.length) {
      current += command.slice(i, i + 2);
      i++;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote.at(-1)) quote = null;
      continue;
    }
    quote = shellQuoteAt(command, i);
    if (quote !== null) {
      current += quote;
      i += quote.length - 1;
      continue;
    }
    // An unquoted word-initial `#` begins a shell comment: ignore the rest of
    // the line INCLUDING any separators in it, so `cat urls.txt # inspect; gh
    // pr comment …` does not split the comment's `;` into a phantom creation.
    if (
      ch === '#' &&
      (i === 0 || /\s/.test(command[i - 1]!) || current.trim() === '')
    ) {
      while (
        i + 1 < command.length &&
        command[i + 1] !== '\n' &&
        command[i + 1] !== '\r'
      ) {
        i++;
      }
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r') {
      segments.push(current);
      current = '';
      continue;
    }
    if (ch === '&') {
      // `&&` ends a stage; `&>` and `>&` are redirections, not boundaries; a
      // lone `&` backgrounds the command and ends the stage.
      if (command[i + 1] === '&') {
        segments.push(current);
        current = '';
        i++;
      } else if (command[i + 1] === '>' || current.endsWith('>')) {
        current += ch;
      } else {
        segments.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote !== null) return [];
  segments.push(current);
  return segments;
}

/**
 * A path-based creation must be led by `gh api` / `curl`, optionally behind a
 * wrapper command (env/time/nohup/command/sudo with its flags/assignments), an
 * assignment capture (`cid=$(…)` / backticks), or bare environment assignments
 * (`FOO=1 gh api …`). The lead-in is what rejects a read-only search that merely
 * quotes a creation (`rg 'gh api … -X POST'`): its stage starts with the search
 * tool, not a wrapper or the API command. A flag's optional value never consumes
 * the `gh` of `gh api`.
 */
const API_STAGE_START =
  /^\s*(?:(?:env|time|nohup|command|sudo)\s+(?:(?:-[A-Za-z][A-Za-z-]*(?:\s+(?!gh\b)[^\s]+)?|[A-Za-z_][A-Za-z0-9_]*=[^\s]*)\s+)*|[A-Za-z_][A-Za-z0-9_]*=(?:\$\(|`)\s*|[A-Za-z_][A-Za-z0-9_]*=[^\s]*\s+)*(?:gh\s+api|curl)\b/;

function segmentIsCreation(rawSegment: string): boolean {
  // A trailing shell comment is not part of the command: `… # gh pr comment`
  // must not pass for a creation.
  const segment = stripShellComment(rawSegment);
  // An explicit GET is a read even with field flags (gh api sends them as query
  // parameters on a GET). Unwrap a quoted GET method value first so the veto
  // still sees it, then strip quoted spans so GET text inside a body does not
  // veto a genuine POST.
  const getProbe = stripQuotedSpans(
    segment.replace(QUOTED_GET_VALUE_PATTERN, '$1GET'),
  );
  if (EXPLICIT_GET_PATTERN.test(getProbe)) return false;
  const stripped = stripQuotedSpans(segment);
  // curl -G / --get sends a GET even when -d/--data is present (the data becomes
  // query parameters), so a -G listing is a read, not a creation.
  if (
    /\bcurl\b/.test(stripped) &&
    /(?:^|\s)(?:--get|-[A-Za-z]*G[A-Za-z]*)(?:\s|$)/.test(stripped)
  ) {
    return false;
  }
  // The subcommand must be at the command position, not a substring of a comment
  // or a search argument.
  if (SUBCOMMAND_STAGE_START.test(stripped)) return true;
  // A quoted collection path still counts, so test the path patterns on a copy
  // with quote characters removed (content kept). Require the stage to be led by
  // gh api / curl (possibly behind a wrapper or capture) so a read-only search
  // quoting such a command is not mistaken for a creation.
  const unwrapped = segment.replace(/['"]/g, '');
  if (
    API_STAGE_START.test(unwrapped) &&
    PATH_PATTERNS.some((pattern) => pattern.test(unwrapped))
  ) {
    return true;
  }
  return false;
}

/** The first stage that is a creation, for both detection and target typing. */
function creationSegment(command: string): string | undefined {
  return commandSegments(command).find((segment) => segmentIsCreation(segment));
}

/**
 * Split a (heredoc-stripped) command into INDEPENDENT commands on `;`, `&&`,
 * `||`, a backgrounding `&`, and newlines — but NOT on a pipe `|`, which keeps a
 * pipeline together (a downstream filter such as `tee` passes the creation's
 * output through). Quote- and comment-aware, like segmentation.
 */
function splitIndependentCommands(command: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: ShellQuote | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === '\\' && quote !== "'" && i + 1 < command.length) {
      current += command.slice(i, i + 2);
      i++;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote.at(-1)) quote = null;
      continue;
    }
    quote = shellQuoteAt(command, i);
    if (quote !== null) {
      current += quote;
      i += quote.length - 1;
      continue;
    }
    if (
      ch === '#' &&
      (i === 0 || /\s/.test(command[i - 1]!) || current.trim() === '')
    ) {
      while (
        i + 1 < command.length &&
        command[i + 1] !== '\n' &&
        command[i + 1] !== '\r'
      ) {
        i++;
      }
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      parts.push(current);
      current = '';
      continue;
    }
    if (ch === '|') {
      if (command[i + 1] === '|') {
        parts.push(current);
        current = '';
        i++;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '&') {
      if (command[i + 1] === '&') {
        parts.push(current);
        current = '';
        i++;
      } else if (command[i + 1] === '>' || current.endsWith('>')) {
        current += ch;
      } else {
        parts.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/**
 * Whether the command redirects its STDOUT (so it contributes no visible
 * output). A `>`/`1>`/`>>`/`&>` redirect sends stdout away; a `2>` (or other
 * non-1 fd) redirect only touches stderr and leaves stdout visible. Operate on
 * a quote-stripped probe so a `>` inside a body does not count.
 */
function hasStdoutRedirect(probe: string): boolean {
  return /(?:^|[^\d])(?:1?>|&>)/.test(probe);
}

/**
 * Whether the command writes nothing to stdout, so it cannot be the source of
 * the visible comment-shaped output. State-changing builtins (`cd`, `unset`,
 * `shift`, `wait`, `read`, …) produce no stdout, and a bare shell closer such as
 * `)` is not a command at all. Counting these as stdout writers would veto
 * legitimate `cd … && create` chains. A leading `(`/`)` and whitespace are
 * stripped first so a subshell's `(cd …` is recognised too.
 *
 * `export` and `set` are only silent for operand shapes that PROVABLY cannot
 * print (`export NAME=…`, `set -e`). Bare, they print the variables, and so do
 * `export -p`, `set -o` and `set +o`. The shell removes quotes, backslashes and
 * ANSI-C `$'…'` before the builtin sees its arguments, and an expansion can turn
 * into a printing flag (`export $FLAGS` with `FLAGS=-p`), so silence is granted
 * only to literal words of a known-silent shape — never to a word whose text we
 * cannot resolve. Over-counting a producer only costs an attribution; crediting
 * a reader as an author would withhold a comment it never wrote.
 */
const NO_STDOUT_FIRST_WORDS = new Set([
  'cd',
  'unset',
  'shift',
  'wait',
  'read',
  'return',
  'exit',
  'break',
  'continue',
  'true',
  'false',
  ':',
]);

/**
 * Characters that cannot take part in ANY shell expansion when unquoted, so a
 * word built only from them is provably literal. This is a whitelist on
 * purpose: enumerating dangerous characters kept missing one (`*?[`, then
 * extglob `@(…)`, `+(…)`, `!(…)`), and each miss let `nullglob` delete the word
 * and turn `set <pattern>` into a bare, printing `set`. `@` and `+` are safe
 * alone — extglob needs the `(`, which is not in the set.
 */
const LITERAL_WORD_CHAR = /[A-Za-z0-9_=./:@%+,-]/;

/**
 * An operand word after the shell's quote removal. `expandable` records that
 * the shell may still expand, split or delete the word. Only SINGLE quotes and
 * backslash escapes make text literal: double quotes suppress splitting and
 * globbing but NOT expansion, and `"$@"` / `"${a[@]}"` expand to ZERO words when
 * there are no positional parameters / the array is empty — leaving the bare,
 * printing `set`. A `$` or backtick inside double quotes therefore still flags
 * the word, which also refuses the harmless `set "$E"`; that is the fail-open
 * direction and cheaper than modelling which expansions preserve a word.
 */
interface ShellWord {
  text: string;
  expandable: boolean;
}

/**
 * Split operand text into words and remove the quoting the shell removes:
 * quote delimiters, `\x` escapes and the `$` of an ANSI-C `$'…'`. Expansions are
 * NOT performed; a word that could still be expanded is flagged so the caller
 * refuses to prove anything about it.
 */
function shellWords(text: string): ShellWord[] {
  const words: ShellWord[] = [];
  let current = '';
  let expandable = false;
  let started = false;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        current += text[++i];
      } else {
        // Double quotes do not stop parameter/command expansion.
        if (quote === '"' && (ch === '$' || ch === '`')) expandable = true;
        current += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      current += text[++i];
      started = true;
      continue;
    }
    if (ch === '$' && text[i + 1] === "'") {
      quote = "'";
      started = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        words.push({ text: current, expandable });
        current = '';
        expandable = false;
        started = false;
      }
      continue;
    }
    if (!LITERAL_WORD_CHAR.test(ch)) expandable = true;
    current += ch;
    started = true;
  }
  if (started) words.push({ text: current, expandable });
  return words;
}

/**
 * `set` prints with no operands and for a trailing `-o`/`+o` (which list the
 * options). Any other literal option cluster or positional word is silent; a
 * cluster containing `p` is refused outright, since `export`-style printing is
 * the failure this guards and `set -p` costs at most one attribution.
 */
function setOperandsAreSilent(words: ShellWord[]): boolean {
  if (words.length === 0) return false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    // Past `--` nothing is an option, and `set` with positional parameters never
    // prints — even if a later word expands away or matches no file.
    if (word.text === '--') return true;
    if (/^[-+][A-Za-z]+$/.test(word.text)) {
      if (word.text.includes('p')) return false;
      if (word.text.endsWith('o') && i === words.length - 1) return false;
      continue;
    }
    if (word.expandable) return false;
  }
  return true;
}

function writesNoStdout(command: string): boolean {
  const words = shellWords(command.replace(/^[()\s]+/, ''));
  const first = words[0]?.text;
  if (first === undefined) return true;
  if (NO_STDOUT_FIRST_WORDS.has(first)) return true;
  const operands = words.slice(1);
  if (first === 'export') {
    // A literal `NAME` / `NAME=value` word can never be read as an option. It
    // must also survive the shell: any expandable operand could be deleted by
    // `nullglob`, leaving a bare `export`. That refuses `export PATH=$PATH:/x`,
    // which bash itself keeps, because the expanded word cannot be proven to
    // survive in every shell — a lost attribution, never a wrong one.
    return (
      operands.length > 0 &&
      operands.every(
        (word) =>
          !word.expandable &&
          /^[A-Za-z_][A-Za-z0-9_]*(?:=[\s\S]*)?$/.test(word.text),
      )
    );
  }
  if (first === 'set') return setOperandsAreSilent(operands);
  return false;
}

/**
 * Whether a pipeline's downstream stage provably passes the creation's stdout
 * through. `tee` copies stdin to stdout (its operands are output FILES) and a
 * bare `cat` reads stdin. Any other stage may ignore stdin and print its own
 * output — `create | cat url.txt` prints the FILE, not the creation's result —
 * so the origin is no longer provable and nothing is attributed. An input
 * redirect overrides the pipe as well: in `create | tee < url.txt` the `tee`
 * reads the FILE, so even a passthrough command no longer proves the source.
 */
function passesStdinThrough(rawStage: string): boolean {
  const stage = stripQuotedSpans(stripShellComment(rawStage)).trim();
  // `< file` and `<<< word` both replace the pipe as this stage's stdin.
  if (stage.includes('<')) return false;
  return /^tee(?:\s|$)/.test(stage) || stage === 'cat';
}

/**
 * Whether the creation's output cannot be proven to be the result we see. The
 * visible stdout must be provably the creation's: attribute only when exactly
 * ONE independent command writes to stdout and that command leads with the
 * creation. Any other stdout-producing command — before OR after the creation,
 * API or not (`cat url.txt` prints a comment URL just as a read does) — makes
 * the origin unprovable. A command whose stdout is redirected (`> file`,
 * `>/dev/null`, `&>`), a pure assignment, or a no-stdout builtin (`cd`, `unset`,
 * `shift`, `wait`, …; `export`/`set` only in provably silent operand forms) /
 * bare shell closer contributes no visible output and does not block: the heredoc that
 * writes the body to a file still lets the creation that follows it attribute,
 * and `cd … && create` is not vetoed. A stderr-only redirect (`2>`) does NOT
 * silence stdout. A pipe keeps a pipeline together only while every downstream
 * stage provably passes that stdout through (`create | tee`, `create | cat`);
 * `create | cat url.txt` prints a FILE, and an input redirect overrides the pipe
 * (`create | tee < url.txt`), so both attribute nothing. Silence is judged from
 * the argument TEXT with the shell's own quote removal, never from
 * quote-stripped spans — `export '-p'`, `export \-p` and `export $'-p'` all print
 * just like `export -p`, and only literal `NAME`/`NAME=value` operands (or a
 * provably silent `set` option list) are exempt, where "literal" is a whitelist
 * of characters that cannot expand (see LITERAL_WORD_CHAR) rather than a list
 * of dangerous ones: `nullglob` deletes `set *` and extglob `set @(zzz)` alike,
 * leaving a bare, printing `set`. Quoted characters are literal and stay exempt.
 * A shell conditional/loop is ambiguous (static analysis cannot prove which
 * branch executed). When the source cannot be proven, attribute nothing
 * (fail-open: the author may self-echo once, but a mere reader is never
 * credited with comments it only read).
 */
function creationOutputIsAmbiguous(stripped: string): boolean {
  const segments = commandSegments(stripped).map((segment) =>
    stripQuotedSpans(stripShellComment(segment)),
  );
  if (
    segments.some((segment) =>
      /^\s*(?:if|then|else|elif|fi|case|esac|while|until|for|do|done)\b/.test(
        segment,
      ),
    )
  ) {
    return true;
  }
  const apiCommands = segments.filter((segment) =>
    API_COMMAND_LEAD.test(segment),
  );
  if (apiCommands.length >= 2) return true;
  // Structural source proof over the WHOLE command: count the independent
  // commands that write to stdout; the creation must be the only one.
  const producers: string[] = [];
  for (const independent of splitIndependentCommands(stripped)) {
    const probe = stripQuotedSpans(stripShellComment(independent)).trim();
    if (probe === '') continue;
    if (hasStdoutRedirect(probe)) continue;
    // Silence is decided on the argument TEXT, never on quote-stripped spans:
    // stripping turns `export '-p'` into `export ''`, an empty operand that
    // would look silent even though the shell prints the variables.
    if (writesNoStdout(stripShellComment(independent).trim())) continue;
    // A pure assignment produces no stdout; an env-prefixed creation does (and
    // is recognised as a creation, so it is not excluded here).
    if (
      !segmentIsCreation(independent) &&
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(probe)
    ) {
      continue;
    }
    producers.push(independent);
  }
  if (producers.length !== 1) return true;
  const stages = commandSegments(producers[0]!).filter(
    (stage) => stage.trim() !== '',
  );
  if (stages.length === 0 || !segmentIsCreation(stages[0]!)) return true;
  // Leading the pipeline is not enough: every downstream stage must provably
  // pass that stdout through, or it may print its own output instead.
  return stages.slice(1).some((stage) => !passesStdinThrough(stage));
}

/**
 * Which collection the creation stage targeted, for bare JSON `id`s. Inspect the
 * creation stage only, so a command that also reads another collection does not
 * key the created id to the wrong one.
 */
function creationTarget(
  segment: string,
): 'issue-comment' | 'review-comment' | undefined {
  const unwrapped = segment.replace(/['"]/g, '');
  if (/\bissues\/\d+\/comments\b/.test(unwrapped)) return 'issue-comment';
  if (/\bpulls\/\d+\/comments\b/.test(unwrapped)) return 'review-comment';
  return undefined;
}

/**
 * The leading balanced `{…}` object, tolerating a trailer: real creations often
 * print the JSON object and then a status line (`…}\nALL DONE`). Returns the
 * object's substring, or undefined when the braces never balance. Braces inside
 * JSON strings do not count. The caller still requires the output to start with
 * `{`, so this only relaxes the trailing edge, not the leading one.
 */
function leadingJsonObject(text: string): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(0, i + 1);
    }
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}

function transcriptParts(entry: unknown, type: string): readonly unknown[] {
  const record = asRecord(entry);
  if (record?.['type'] !== type) return [];
  const parts = asRecord(record['message'])?.['parts'];
  return Array.isArray(parts) ? parts : [];
}

const FUNCTION_CALL_PART_KEY = 'functionCall';
const FUNCTION_RESPONSE_PART_KEY = 'functionResponse';
const ATTRIBUTION_PART_KEYS = [
  FUNCTION_CALL_PART_KEY,
  FUNCTION_RESPONSE_PART_KEY,
] as const;

/** Index pending shell tool calls (and evict non-shell reuses of an id). */
export function indexShellCalls(
  entry: unknown,
  commands: Map<string, string>,
): void {
  for (const part of transcriptParts(entry, 'assistant')) {
    const call = asRecord(asRecord(part)?.[FUNCTION_CALL_PART_KEY]);
    const id = call?.['id'];
    const name = call?.['name'];
    if (typeof id !== 'string' || id === '' || typeof name !== 'string')
      continue;
    const args = asRecord(call?.['args']);
    const target = name === 'tool_call' ? args?.['name'] : name;
    const shellArgs =
      name === 'tool_call' ? asRecord(args?.['arguments']) : args;
    const command = shellArgs?.['command'];
    if (
      typeof target === 'string' &&
      SHELL_TOOL_NAMES.has(target) &&
      typeof command === 'string'
    ) {
      commands.set(id, command);
    } else {
      commands.delete(id);
    }
  }
}

/** Extract posted comment IDs, consuming pending calls when their results arrive. */
export function extractPostedCommentIds(
  entry: unknown,
  commands?: Map<string, string>,
): string[] {
  const ids = new Set<string>();
  for (const part of transcriptParts(entry, 'tool_result')) {
    const fr = asRecord(asRecord(part)?.[FUNCTION_RESPONSE_PART_KEY]);
    const name = fr?.['name'];
    const id = fr?.['id'];
    const linkedCommand =
      typeof id === 'string' ? commands?.get(id) : undefined;
    if (typeof id === 'string') commands?.delete(id);
    if (
      typeof name !== 'string' ||
      (!SHELL_TOOL_NAMES.has(name) &&
        !(name === 'tool_call' && linkedCommand !== undefined))
    ) {
      continue;
    }
    const rawOutput = asRecord(fr?.['response'])?.['output'];
    if (typeof rawOutput !== 'string') continue;

    // A rewritten command is JSON-encoded on one line, so it cannot imitate
    // a header even when it contains newlines. Legacy results carry a verbatim
    // command, which may also differ from the original recorded arguments.
    const executedPrefix = 'Executed Command: ';
    const legacyPrefix = 'Command: ';
    // The framing comes off first; a command line stands behind it now. An
    // older result put a legacy echo ahead of the framing and carries the
    // framing again behind the command, which is stripped below.
    let output = unframed(rawOutput);
    const legacy = output.startsWith(legacyPrefix);
    let commandText = linkedCommand;
    if (output.startsWith(executedPrefix)) {
      const lineEnd = output.indexOf('\n');
      if (lineEnd === -1) continue;
      let decoded: unknown;
      try {
        decoded = JSON.parse(output.slice(executedPrefix.length, lineEnd));
      } catch {
        continue;
      }
      if (typeof decoded !== 'string') continue;
      commandText = decoded;
      output = unframed(output.slice(lineEnd + 1));
    }
    const headerPattern =
      /(?:^|\n)Directory: [^\n]*(?:\n(?!Directory: |Output(?: \(stdout and stderr combined\))?: )[^\n]*)*\n(Output(?: \(stdout and stderr combined\))?): /g;
    const header = headerPattern.exec(output);
    const outputPattern = /\n(Output(?: \(stdout and stderr combined\))?): /g;
    const boundary = legacy ? (header ?? outputPattern.exec(output)) : header;
    if (!boundary) continue;
    if (legacy) {
      commandText = output.slice(legacyPrefix.length, boundary.index);
      // A legacy echo carries the framing between the command and the block.
      for (const { afterCommand } of FRAMINGS) {
        if (commandText.endsWith(afterCommand)) {
          commandText = commandText.slice(0, -afterCommand.length);
          break;
        }
      }
    } else if (boundary.index !== 0) {
      continue;
    }
    if (commandText === undefined) continue;

    const command = stripHeredocBodies(commandText);
    if (command === undefined) continue;
    const segment = creationSegment(command);
    if (!segment) continue;
    const resultStart = boundary.index + boundary[0].length;
    const errorPrefix =
      boundary[1] === 'Output' ? '\nError:' : '\nExecution Error:';
    const firstError = output.indexOf(errorPrefix, resultStart);
    const footerPattern =
      /\nExit Code: (-?\d+|\(none\))(?:\nSignal: (?:-?\d+|\(none\))\nProcess Group PGID: (?:-?\d+|\(none\)))?(?=\n\n|\n?$)/g;
    footerPattern.lastIndex = firstError === -1 ? output.length : firstError;
    const footer = firstError === -1 ? null : footerPattern.exec(output);
    const metadataStart = footer?.index ?? output.length;
    const nextHeader = header ? headerPattern.exec(output) : null;
    if (nextHeader && nextHeader.index < metadataStart) continue;

    const successError = `${errorPrefix} (none)`;
    const successErrorStart = metadataStart - successError.length;
    const resultEnd =
      footer?.[1] === '0' &&
      successErrorStart >= resultStart &&
      output.startsWith(successError, successErrorStart)
        ? successErrorStart
        : firstError === -1
          ? metadataStart
          : firstError;
    outputPattern.lastIndex = header ? resultEnd : resultStart;
    const nextOutput = outputPattern.exec(output);
    if (nextOutput && nextOutput.index < metadataStart) continue;
    const result = output.slice(resultStart, resultEnd);

    // The output must be attributable to the creation. When another gh/curl
    // command runs AFTER the creation, it may have produced the output —
    // whatever its shape (URL, JSON object, or bare id) — so attribute nothing
    // (fail-open: the author may self-echo once, but a mere reader is never
    // credited with comments it only read). This gates every result shape below,
    // not just the bare-URL one.
    if (creationOutputIsAmbiguous(command)) continue;

    // Harvest only a creation-shaped response, never a listing or free text.
    // Prefer the structured result: a single JSON object's top-level id is the
    // created comment, and a URL quoted inside its body is data, not another
    // posted comment — so do not URL-scan a structured result. A bare id is the
    // `--jq '.id'` shape; a single comment URL is the `gh pr comment` shape.
    const target = creationTarget(segment);
    const trimmed = result.trim();
    const keyFor = (id: string | number): string =>
      target === 'issue-comment' ? issueCommentKey(id) : reviewCommentKey(id);
    if (target && trimmed.startsWith('{')) {
      // A creation may print the JSON object plus a trailer line (`…}\nALL
      // DONE`); parse the leading balanced object rather than requiring the
      // whole output to be JSON.
      const objectText = leadingJsonObject(trimmed);
      try {
        const parsed: unknown =
          objectText === undefined ? undefined : JSON.parse(objectText);
        if (
          parsed !== null &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed)
        ) {
          const id = (parsed as { id?: unknown }).id;
          if (typeof id === 'number' && Number.isSafeInteger(id)) {
            ids.add(keyFor(id));
            continue;
          }
        }
      } catch {
        // Not JSON; fall through to the bare shapes.
      }
    }
    if (target && /^\d+$/.test(trimmed)) {
      ids.add(keyFor(trimmed));
      continue;
    }
    const urlMatches = [...result.matchAll(/issuecomment-(\d+)/g)].map((m) =>
      issueCommentKey(m[1]!),
    );
    urlMatches.push(
      ...[...result.matchAll(/discussion_r(\d+)/g)].map((m) =>
        reviewCommentKey(m[1]!),
      ),
    );
    if (urlMatches.length === 1) {
      ids.add(urlMatches[0]!);
    }
  }
  return [...ids];
}

interface TranscriptScanCache {
  size: number;
  mtimeMs: number;
  /** Bytes consumed up to (and including) the last complete newline. */
  offset: number;
  ids: Set<string>;
  pendingShellCommands: Map<string, string>;
}

const scanCache = new Map<string, TranscriptScanCache>();

const debugLogger = createDebugLogger('POSTED_COMMENT_ATTRIBUTION');
const PERMANENT_SPAWN_ERROR_CODES = new Set([
  'ENOENT',
  'EACCES',
  'ENOEXEC',
  'EPERM',
]);

export type PostedCommentRustSpawn = typeof spawn;
let rustSpawnImpl: PostedCommentRustSpawn = spawn;
let rustInactivityTimeoutMs = SESSION_SCAN_INACTIVITY_TIMEOUT_MS;

export function setPostedCommentRustScanTestHooksForTesting(hooks?: {
  spawn?: PostedCommentRustSpawn;
  inactivityTimeoutMs?: number;
}): void {
  rustSpawnImpl = hooks?.spawn ?? spawn;
  rustInactivityTimeoutMs =
    hooks?.inactivityTimeoutMs ?? SESSION_SCAN_INACTIVITY_TIMEOUT_MS;
}

/**
 * Bound the cache like the worker's wake-cwd cache: each entry retains a full
 * id set for the life of the process, so an unbounded map would grow with every
 * session ever looked up. Evict the oldest entry when full; an evicted session
 * simply rescans on its next lookup.
 */
const MAX_TRANSCRIPT_SCAN_CACHE = 256;

/** Test hook: drop cached scans (e.g. when a fixture rewrites a transcript). */
export function clearPostedCommentScanCache(): void {
  scanCache.clear();
}

/**
 * Streaming chunk size for the transcript scan. Working memory is bounded by
 * one chunk plus `SESSION_TRANSCRIPT_MAX_LINE_BYTES` (plus transient
 * concat/decode copies for a single line up to that cap) instead of the whole
 * unread range, so neither a multi-hundred-MiB transcript nor a single
 * oversized record past V8's max string length can trigger
 * `ERR_STRING_TOO_LONG` or stall the cached offset.
 */
export const SCAN_CHUNK_BYTES = 256 * 1024;

/**
 * Byte markers every line that can change attribution must contain, derived
 * from the same part keys `indexShellCalls` and `extractPostedCommentIds`
 * read. ASCII markers cannot occur inside a multi-byte UTF-8 sequence, so
 * searching the raw bytes is exact and skips decoding and JSON.parse for the
 * vast majority of transcript lines (telemetry, prose) that carry neither.
 * `\u` is the escape hatch: a key written with unicode escapes
 * (`\u0066unctionCall`) carries no literal marker, so any line with a `\u`
 * escape is still decoded and parsed.
 */
const ATTRIBUTION_LINE_MARKERS: readonly Buffer[] = [
  ...ATTRIBUTION_PART_KEYS.map((key) => Buffer.from(key)),
  Buffer.from('\\u'),
];

interface PostedCommentRustParser {
  pushText(text: string): void;
  finish(): void;
  readonly invalid: boolean;
  readonly sawHeader: boolean;
  readonly sawDone: boolean;
  readonly consumed: number | undefined;
}

function createPostedCommentRustParser(
  rangeLength: number,
  maxFrameChars: number,
  onLine: (text: string) => void,
  onViolation: (reason: string) => void,
): PostedCommentRustParser {
  let pending = '';
  let invalid = false;
  let sawHeader = false;
  let sawDone = false;
  let consumed: number | undefined;

  const violate = (reason: string): void => {
    if (invalid) return;
    invalid = true;
    onViolation(reason);
  };

  const handleFrame = (line: string): void => {
    if (invalid) return;
    if (line.length === 0) {
      violate('empty frame');
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      violate('malformed frame');
      return;
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      violate('non-object frame');
      return;
    }
    const frame = parsed as Record<string, unknown>;
    if (!sawHeader) {
      if (frame['version'] !== 1 || frame['type'] !== 'header') {
        violate('first frame is not header');
        return;
      }
      sawHeader = true;
      return;
    }
    const type = frame['type'];
    if (type === 'line') {
      if (sawDone) {
        violate('line after done');
        return;
      }
      const text = frame['text'];
      if (typeof text !== 'string') {
        violate('line text is not a string');
        return;
      }
      onLine(text);
      return;
    }
    if (type === 'done') {
      if (sawDone) {
        violate('duplicate done frame');
        return;
      }
      const value = frame['consumed'];
      if (
        typeof value !== 'number' ||
        !Number.isSafeInteger(value) ||
        value < 0 ||
        value > rangeLength
      ) {
        violate('invalid consumed count');
        return;
      }
      consumed = value;
      sawDone = true;
      return;
    }
    violate('unexpected frame type');
  };

  return {
    pushText(text: string): void {
      if (invalid) return;
      let offset = 0;
      while (offset < text.length && !invalid) {
        const nl = text.indexOf('\n', offset);
        if (nl === -1) {
          const tail = text.slice(offset);
          if (pending.length + tail.length > maxFrameChars) {
            violate('unterminated frame exceeded cap');
            return;
          }
          pending += tail;
          return;
        }
        const segment = text.slice(offset, nl);
        if (pending.length + segment.length > maxFrameChars) {
          violate('frame exceeded cap');
          return;
        }
        const line = pending ? pending + segment : segment;
        pending = '';
        handleFrame(line);
        offset = nl + 1;
      }
    },
    finish(): void {
      if (invalid) return;
      if (pending.length > 0) {
        violate('unterminated frame');
        return;
      }
      if (!sawHeader) {
        violate('missing header frame');
        return;
      }
      if (!sawDone || consumed === undefined) {
        violate('missing done frame');
      }
    },
    get invalid(): boolean {
      return invalid;
    },
    get sawHeader(): boolean {
      return sawHeader;
    },
    get sawDone(): boolean {
      return sawDone;
    },
    get consumed(): number | undefined {
      return consumed;
    },
  };
}

async function scanTranscriptLinesWithRust(
  path: string,
  start: number,
  end: number,
  maxLineBytes: number,
  onLine: (line: string) => void,
): Promise<number | undefined> {
  const binary = resolveSessionScanner();
  if (!binary) return undefined;
  const rangeLength = end - start;
  const args = [
    'scan-posted-comments',
    path,
    '--offset',
    String(start),
    '--max-line-bytes',
    String(maxLineBytes),
  ];
  const maxFrameChars =
    maxLineBytes > Math.floor((Number.MAX_SAFE_INTEGER - 1024) / 6)
      ? Number.MAX_SAFE_INTEGER
      : maxLineBytes * 6 + 1024;

  if (rustSpawnImpl === spawn && isSessionScannerWorkerEnabled()) {
    const abortController = new AbortController();
    let protocolViolation = false;
    let workerEmittedAny = false;
    const parser = createPostedCommentRustParser(
      rangeLength,
      maxFrameChars,
      (text) => {
        workerEmittedAny = true;
        onLine(text);
      },
      () => {
        protocolViolation = true;
        abortController.abort();
      },
    );
    const workerResult = await runSessionScannerWorker({
      binaryPath: binary,
      op: 'scan-posted-comments',
      args: args.slice(1),
      stream: true,
      timeoutMs: rustInactivityTimeoutMs,
      signal: abortController.signal,
      onChunk: (text) => parser.pushText(text),
    });
    if (workerResult.kind === 'ok') {
      parser.finish();
      if (
        !protocolViolation &&
        !parser.invalid &&
        parser.sawHeader &&
        parser.sawDone &&
        parser.consumed !== undefined
      ) {
        recordSessionScannerOutcome(binary, 'healthy');
        return parser.consumed;
      }
      recordSessionScannerOutcome(binary, 'healthy');
      return undefined;
    }
    if (workerResult.kind === 'error') {
      if (workerResult.exitCode === 2) {
        retireSessionScannerBinary(
          binary,
          `exit code 2: ${workerResult.message}`,
        );
      }
      recordSessionScannerOutcome(binary, 'healthy');
      return undefined;
    }
    if (
      protocolViolation ||
      parser.invalid ||
      workerEmittedAny ||
      workerResult.kind === 'aborted' ||
      (workerResult.kind === 'fallback' && workerResult.reason === 'timeout')
    ) {
      recordSessionScannerOutcome(binary, 'healthy');
      return undefined;
    }
    // Worker unavailable / unsupported / busy: fall through to one-shot spawn.
  }

  return await new Promise<number | undefined>((resolve) => {
    let settled = false;
    let timedOut = false;
    let sawStdout = false;
    let child: ReturnType<PostedCommentRustSpawn>;
    try {
      child = rustSpawnImpl(binary, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code && PERMANENT_SPAWN_ERROR_CODES.has(code)) {
        retireSessionScannerBinary(binary, `spawn error ${code}`);
      } else {
        debugLogger.debug(
          `Rust scan-posted-comments spawn error: ${(err as Error).message}`,
        );
      }
      recordSessionScannerOutcome(binary, 'healthy');
      resolve(undefined);
      return;
    }

    const stderrChunks: string[] = [];
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderrChunks.length < 8) stderrChunks.push(chunk);
    });

    const finish = (value: number | undefined): void => {
      if (settled) return;
      settled = true;
      watchdog.clear();
      resolve(value);
    };

    const failProtocol = (reason: string): void => {
      if (settled) return;
      recordSessionScannerOutcome(binary, 'healthy');
      const stderrText = stderrChunks.join('').trim();
      debugLogger.debug(
        `Rust scan-posted-comments protocol abort (${reason})${stderrText ? `: ${stderrText}` : ''}; falling back to JS.`,
      );
      try {
        child.kill('SIGKILL');
      } catch {
        // Child may already have exited.
      }
      finish(undefined);
    };

    const watchdog = createSessionScanInactivityWatchdog(
      'scan-posted-comments',
      child,
      () => {
        timedOut = true;
        recordSessionScannerOutcome(binary, 'healthy');
        finish(undefined);
      },
      debugLogger,
      rustInactivityTimeoutMs,
    );

    const parser = createPostedCommentRustParser(
      rangeLength,
      maxFrameChars,
      onLine,
      failProtocol,
    );
    const decoder = new StringDecoder('utf8');
    child.stdout?.on('data', (rawChunk: Buffer | string) => {
      if (settled || parser.invalid) return;
      if (rawChunk.length > 0) {
        sawStdout = true;
        watchdog.reset();
      }
      const text =
        typeof rawChunk === 'string' ? rawChunk : decoder.write(rawChunk);
      parser.pushText(text);
    });
    child.stdout?.on('end', () => {
      if (settled || parser.invalid) return;
      const tail = decoder.end();
      if (tail) parser.pushText(tail);
    });

    child.once('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      const code = err.code;
      if (code && PERMANENT_SPAWN_ERROR_CODES.has(code)) {
        retireSessionScannerBinary(binary, `spawn error ${code}`);
      } else {
        debugLogger.debug(
          `Rust scan-posted-comments spawn error: ${err.message}`,
        );
      }
      recordSessionScannerOutcome(binary, 'healthy');
      finish(undefined);
    });

    child.once('close', (code, signal) => {
      if (settled || timedOut || parser.invalid) {
        finish(undefined);
        return;
      }
      if (code === 2 || code === 126 || code === 127) {
        retireSessionScannerBinary(
          binary,
          `exit code ${code}${stderrChunks.length ? `: ${stderrChunks.join('').trim()}` : ''}`,
        );
        recordSessionScannerOutcome(binary, 'healthy');
        finish(undefined);
        return;
      }
      if (signal === 'SIGKILL' && !sawStdout) {
        recordSessionScannerOutcome(
          binary,
          'sigkill-empty',
          'scan-posted-comments',
        );
        debugLogger.debug(
          `Rust scan-posted-comments fallback (code=${code}, signal=${signal}, done=${parser.sawDone})`,
        );
        finish(undefined);
        return;
      }
      parser.finish();
      if (settled || parser.invalid) {
        finish(undefined);
        return;
      }
      if (
        code !== 0 ||
        signal !== null ||
        !parser.sawHeader ||
        !parser.sawDone ||
        parser.consumed === undefined
      ) {
        recordSessionScannerOutcome(binary, 'healthy');
        debugLogger.debug(
          `Rust scan-posted-comments fallback (code=${code}, signal=${signal}, done=${parser.sawDone})`,
        );
        finish(undefined);
        return;
      }
      recordSessionScannerOutcome(binary, 'healthy');
      finish(parser.consumed);
    });
  });
}

/**
 * Scan the complete newline-terminated lines of [start, end), passing each
 * marker-carrying line's decoded text to `onLine`, and return the bytes
 * consumed (up to and including the last complete newline). A trailing
 * partial line is left for the next scan so a mid-write append is never
 * parsed as a broken record. Non-final fragments of a line spanning chunks are
 * copied once each and joined at its end, so a single huge line stays
 * linear-time. Any single record exceeding `getSessionTranscriptMaxLineBytes()`
 * drops its buffered fragments and skips decoding while still counting its
 * bytes as consumed, so one oversized record never stalls attribution of later
 * lines.
 */
export async function scanTranscriptLines(
  path: string,
  start: number,
  end: number,
  onLine: (line: string) => void,
  onRestart?: () => void,
): Promise<number> {
  if (end <= start) return 0;
  const maxLineBytes = getSessionTranscriptMaxLineBytes();
  let rustEmitted = false;
  const rustConsumed = await scanTranscriptLinesWithRust(
    path,
    start,
    end,
    maxLineBytes,
    (line) => {
      rustEmitted = true;
      onLine(line);
    },
  );
  if (rustConsumed !== undefined) return rustConsumed;
  if (rustEmitted) onRestart?.();
  let consumed = 0;
  let lineBytes = 0;
  const fragments: Buffer[] = [];
  const stream = fs.createReadStream(path, {
    start,
    end: end - 1,
    highWaterMark: SCAN_CHUNK_BYTES,
  });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let lineStart = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, lineStart);
      if (newline === -1) {
        const remaining = chunk.length - lineStart;
        if (remaining > 0) {
          lineBytes += remaining;
          if (lineBytes > maxLineBytes) {
            fragments.length = 0;
          } else {
            fragments.push(Buffer.from(chunk.subarray(lineStart)));
          }
        }
        break;
      }
      const tail = chunk.subarray(lineStart, newline);
      const totalLength = lineBytes + tail.length;
      consumed += totalLength + 1;
      if (totalLength > maxLineBytes) {
        fragments.length = 0;
      } else {
        let line: Buffer;
        if (fragments.length === 0) {
          line = tail;
        } else {
          fragments.push(tail);
          line = Buffer.concat(fragments, totalLength);
          fragments.length = 0;
        }
        if (ATTRIBUTION_LINE_MARKERS.some((marker) => line.includes(marker))) {
          onLine(line.toString('utf8'));
        }
      }
      lineBytes = 0;
      lineStart = newline + 1;
    }
  }
  return consumed;
}

/**
 * Return the set of comment identifiers the session at `transcriptPath` has
 * posted, scanning incrementally: an unchanged file is answered from cache,
 * a grown file scans only the appended bytes, and a shrunk file rescans from
 * the start. Transcripts are append-only per session, so growth is treated as
 * an append; a file replaced in place by a larger one is not detected (the
 * per-session path makes this a non-goal). A missing or unreadable transcript
 * yields an empty set (fail-open for delivery) — the caller logs it; it is
 * never a reason to prune bindings.
 */
export async function postedCommentIdsForTranscript(
  transcriptPath: string,
): Promise<ReadonlySet<string>> {
  let stats: Awaited<ReturnType<typeof stat>>;
  try {
    stats = await stat(transcriptPath);
  } catch {
    scanCache.delete(transcriptPath);
    return new Set();
  }
  if (!stats.isFile()) return new Set();

  const cached = scanCache.get(transcriptPath);
  if (
    cached &&
    cached.size === stats.size &&
    cached.mtimeMs === stats.mtimeMs
  ) {
    return cached.ids;
  }

  let offset = 0;
  let ids = new Set<string>();
  let pendingShellCommands = new Map<string, string>();
  if (cached && stats.size > cached.size) {
    offset = cached.offset;
    ids = new Set(cached.ids);
    pendingShellCommands = new Map(cached.pendingShellCommands);
  }

  const initialIds = new Set(ids);
  const initialPendingShellCommands = new Map(pendingShellCommands);
  let consumedBytes: number;
  try {
    consumedBytes = await scanTranscriptLines(
      transcriptPath,
      offset,
      stats.size,
      (line) => {
        let entry: unknown;
        try {
          entry = JSON.parse(line);
        } catch {
          return;
        }
        indexShellCalls(entry, pendingShellCommands);
        for (const id of extractPostedCommentIds(entry, pendingShellCommands))
          ids.add(id);
      },
      () => {
        ids.clear();
        for (const id of initialIds) ids.add(id);
        pendingShellCommands.clear();
        for (const [id, command] of initialPendingShellCommands) {
          pendingShellCommands.set(id, command);
        }
      },
    );
  } catch {
    return cached?.ids ?? new Set();
  }

  if (
    scanCache.size >= MAX_TRANSCRIPT_SCAN_CACHE &&
    !scanCache.has(transcriptPath)
  ) {
    const oldest = scanCache.keys().next().value;
    if (oldest !== undefined) scanCache.delete(oldest);
  }
  scanCache.set(transcriptPath, {
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    offset: offset + consumedBytes,
    ids,
    pendingShellCommands,
  });
  return ids;
}
