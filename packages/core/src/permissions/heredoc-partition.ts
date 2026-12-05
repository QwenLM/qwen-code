/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { getShellConfiguration } from '../utils/shell-utils.js';

export interface DataSinkHeredocPartition {
  /** Outer shell segments (with heredoc bodies removed) for Bash(...) matching. */
  outerCommands: string[];
  /** Outer command string with every heredoc body emptied for AST & virtual-op checks. */
  outerWithoutBodies: string;
  /** Raw heredoc bodies (including closing delimiter lines) for restrictive-only checks. */
  bodies: string[];
}

const PURE_DATA_SINK_COMMANDS = new Set([
  'cat',
  '/bin/cat',
  '/usr/bin/cat',
  'tee',
  '/bin/tee',
  '/usr/bin/tee',
]);

const SAFE_PRECEDING_BINARIES = [
  'mkdir',
  'pwd',
  'echo',
  'true',
  'false',
  'ls',
  'stat',
  'wc',
  'grep',
] as const;

// Exact allowlist: `cd` is matched only as the bare shell builtin, and external
// binaries are matched strictly by bare name or exact `/bin/<name>` /
// `/usr/bin/<name>` path (no `startsWith` + `basename` traversal).
const SAFE_PRECEDING_COMMANDS = new Set<string>([
  'cd',
  ...SAFE_PRECEDING_BINARIES.flatMap((name) => [
    name,
    `/bin/${name}`,
    `/usr/bin/${name}`,
  ]),
]);

const MAX_TRACKED_CWDS = 8;
const DELIMITER_RE = /^[A-Za-z0-9_.-]+$/;
const UNQUOTED_DISALLOWED_CHARS = new Set([
  '\\',
  '$',
  '`',
  '(',
  ')',
  '{',
  '}',
  '*',
  '?',
  '[',
  ']',
  '~',
  '#',
]);

interface LineHeredocOpener {
  delim: string;
  stripTabs: boolean;
}

interface ScannedOuterLine {
  segments: string[];
  heredoc: LineHeredocOpener | null;
}

interface ParsedSegmentParts {
  cmdWord: string;
  cmdQuoted: boolean;
  args: string[];
  redirectTargets: string[];
}

/**
 * Trim leading and trailing ASCII space/tab characters by scanning inward from
 * both ends (O(leading + trailing), avoiding quadratic regex backtracking on
 * wide interior whitespace such as fixed-width tables) while preserving
 * non-separator Bash word characters (`\v`, `\f`, `\r`, `\u00a0`, etc.).
 */
export function trimBashSpaces(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (value[start] === ' ' || value[start] === '\t')) {
    start++;
  }
  while (end > start && (value[end - 1] === ' ' || value[end - 1] === '\t')) {
    end--;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

function isDisallowedOuterChar(ch: string): boolean {
  if (UNQUOTED_DISALLOWED_CHARS.has(ch)) return true;
  const code = ch.charCodeAt(0);
  if ((code < 0x20 && ch !== '\t') || code === 0x7f) return true;
  // Reject non-ASCII Unicode whitespace (\u00a0, \u2028, \u2029, etc.) that
  // JS `.trim()` / `\s` treats as whitespace but Bash treats as word chars.
  if (code > 0x7f && /\s/.test(ch)) return true;
  return false;
}

function platformFoldsCase(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin';
}

function normalizeDevicePath(input: string): string {
  const norm = path.posix.normalize(input);
  return platformFoldsCase() ? norm.toLowerCase() : norm;
}

function isDevOrProcCwd(cwd: string): boolean {
  const norm = normalizeDevicePath(cwd);
  return (
    norm === '/dev' ||
    norm.startsWith('/dev/') ||
    norm === '/proc' ||
    norm.startsWith('/proc/')
  );
}

function isDevFdOrProcPath(resolvedPath: string): boolean {
  const norm = normalizeDevicePath(resolvedPath);
  return (
    norm === '/dev/fd' ||
    norm.startsWith('/dev/fd/') ||
    norm === '/dev/stdin' ||
    norm === '/dev/stdout' ||
    norm === '/dev/stderr' ||
    norm === '/dev/tcp' ||
    norm.startsWith('/dev/tcp/') ||
    norm === '/dev/udp' ||
    norm.startsWith('/dev/udp/') ||
    norm === '/proc' ||
    norm.startsWith('/proc/')
  );
}

/**
 * Scan one outer Bash line using a strict positive-evidence allowlist.
 * Returns `null` if the line uses any expansion, escape, pipe, background job,
 * non-standard FD dup, unquoted comment, glob, tilde, subshell, unquoted
 * heredoc delimiter, here-string, or multi-heredoc form.
 */
function scanOuterLine(line: string): ScannedOuterLine | null {
  const segments: string[] = [];
  let segStart = 0;
  let heredoc: LineHeredocOpener | null = null;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote !== null) {
      // Reject `\` inside single quotes too so `splitCompoundCommand`'s dual
      // `'escape-everywhere'` pass can never split an outer command differently
      // from `scanOuterLine`.
      if (ch === '\\' || (quote === '"' && (ch === '$' || ch === '`'))) {
        return null;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (isDisallowedOuterChar(ch)) {
      return null;
    }

    if (ch === ';') {
      if (heredoc !== null || line[i + 1] === ';') return null;
      const seg = trimBashSpaces(line.slice(segStart, i));
      if (seg) segments.push(seg);
      segStart = i + 1;
      continue;
    }

    if (ch === '|') {
      if (i > 0 && line[i - 1] === '>') {
        // `>|` clobber redirect (reject malformed `&>|`, `>>|`, `<>|`).
        if (
          i >= 2 &&
          (line[i - 2] === '&' || line[i - 2] === '>' || line[i - 2] === '<')
        ) {
          return null;
        }
        continue;
      }
      if (line[i + 1] === '|') {
        if (heredoc !== null) return null;
        const seg = trimBashSpaces(line.slice(segStart, i));
        if (seg) segments.push(seg);
        i++;
        segStart = i + 1;
        continue;
      }
      // Pipe (`|` or `|&`) can feed heredoc data to another process.
      return null;
    }

    if (ch === '&') {
      if (line[i + 1] === '&') {
        if (heredoc !== null) return null;
        const seg = trimBashSpaces(line.slice(segStart, i));
        if (seg) segments.push(seg);
        i++;
        segStart = i + 1;
        continue;
      }
      if (line[i + 1] === '>') {
        // `&>` or `&>>` stdout+stderr redirect.
        i += line[i + 2] === '>' ? 2 : 1;
        continue;
      }
      if (i > 0 && (line[i - 1] === '>' || line[i - 1] === '<')) {
        // Reject malformed `>>&1` / `<>&1` / `&>&1`.
        if (
          i >= 2 &&
          (line[i - 2] === '>' || line[i - 2] === '<' || line[i - 2] === '&')
        ) {
          return null;
        }
        // Only standard FD dups (`>&1`, `>&2`, `>&-`, `<&0..2`, `<&-`).
        const isInput = line[i - 1] === '<';
        let p = i + 1;
        while (p < line.length && (line[p] === ' ' || line[p] === '\t')) p++;
        const start = p;
        while (p < line.length && !' \t;&|<>'.includes(line[p]!)) {
          if (isDisallowedOuterChar(line[p]!)) return null;
          p++;
        }
        const target = line.slice(start, p);
        const allowed =
          target === '-' ||
          target === '1' ||
          target === '2' ||
          (isInput && target === '0');
        if (!allowed) return null;
        i = p - 1;
        continue;
      }
      // Bare background `&` can run a concurrent FIFO/socket reader.
      return null;
    }

    if (ch === '<' && line[i + 1] === '<') {
      if (line[i + 2] === '<') {
        // Here-string `<<<`.
        return null;
      }
      if (heredoc !== null) {
        // Multiple heredocs on one line stay on the conservative fallback.
        return null;
      }
      let p = i + 2;
      let stripTabs = false;
      if (line[p] === '-') {
        stripTabs = true;
        p++;
      }
      while (p < line.length && (line[p] === ' ' || line[p] === '\t')) p++;
      const q = line[p];
      if (q !== "'" && q !== '"') {
        // Unquoted heredocs expand inside Bash; keep them on fallback.
        return null;
      }
      const closeIdx = line.indexOf(q, p + 1);
      if (closeIdx === -1) return null;
      const delim = line.slice(p + 1, closeIdx);
      if (!DELIMITER_RE.test(delim)) return null;
      const after = line[closeIdx + 1];
      if (after !== undefined && !' \t<>;&|'.includes(after)) {
        return null;
      }
      heredoc = { delim, stripTabs };
      i = closeIdx;
      continue;
    }
  }

  if (quote !== null) return null;
  const tail = trimBashSpaces(line.slice(segStart));
  if (tail) segments.push(tail);
  return { segments, heredoc };
}

/**
 * Tokenize a single already-validated outer segment into its command word,
 * positional arguments, and redirection target paths. Rejects leading
 * redirections (before the command head) and malformed redirections.
 */
function parseSimpleSegment(segment: string): ParsedSegmentParts | null {
  let cmdWord: string | null = null;
  let cmdQuoted = false;
  const args: string[] = [];
  const redirectTargets: string[] = [];
  let i = 0;

  const readWord = (): { value: string; quoted: boolean } | null => {
    while (i < segment.length && (segment[i] === ' ' || segment[i] === '\t')) {
      i++;
    }
    if (i >= segment.length) return null;
    let value = '';
    let quoted = false;
    let q: "'" | '"' | null = null;
    const start = i;
    while (i < segment.length) {
      const ch = segment[i]!;
      if (q !== null) {
        if (ch === q) {
          q = null;
        } else {
          value += ch;
        }
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quoted = true;
        q = ch;
        i++;
        continue;
      }
      if (' \t<>'.includes(ch)) break;
      if (ch === '&' && segment[i + 1] === '>') break;
      value += ch;
      i++;
    }
    if (q !== null || i === start) return null;
    return { value, quoted };
  };

  while (i < segment.length) {
    while (i < segment.length && (segment[i] === ' ' || segment[i] === '\t')) {
      i++;
    }
    if (i >= segment.length) break;

    // Detect optional numeric FD prefix followed by `<` or `>`, or `&>` / `&>>`.
    let opPos = i;
    while (
      opPos < segment.length &&
      segment[opPos]! >= '0' &&
      segment[opPos]! <= '9'
    ) {
      opPos++;
    }
    const isAmpRedir = segment[i] === '&' && segment[i + 1] === '>';
    const isFdRedir =
      opPos < segment.length &&
      (segment[opPos] === '<' || segment[opPos] === '>');

    if (isAmpRedir || isFdRedir) {
      // Reject leading redirections before the command head.
      if (cmdWord === null) return null;
      let opEnd = isAmpRedir ? i + 2 : opPos + 1;
      if (isAmpRedir && segment[opEnd] === '>') {
        opEnd++;
      } else if (!isAmpRedir) {
        const first = segment[opPos]!;
        const next = segment[opEnd];
        if (first === '<' && next === '<') {
          opEnd++;
          if (segment[opEnd] === '-') opEnd++;
        } else if (
          (first === '>' && (next === '>' || next === '|' || next === '&')) ||
          (first === '<' && (next === '>' || next === '&'))
        ) {
          opEnd++;
        }
      }
      const op = segment.slice(isAmpRedir ? i : opPos, opEnd);
      i = opEnd;
      const target = readWord();
      if (!target) return null;
      if (!op.startsWith('<<') && op !== '>&' && op !== '<&') {
        redirectTargets.push(target.value);
      }
      continue;
    }

    const word = readWord();
    if (!word) return null;
    if (cmdWord === null) {
      cmdWord = word.value;
      cmdQuoted = word.quoted;
    } else {
      args.push(word.value);
    }
  }

  if (cmdWord === null) return null;
  return { cmdWord, cmdQuoted, args, redirectTargets };
}

function isSafePrecedingSegment(
  segment: string,
  trackedCwds: Set<string>,
): boolean {
  const parts = parseSimpleSegment(segment);
  if (
    !parts ||
    parts.cmdQuoted ||
    parts.cmdWord.includes('=') ||
    !SAFE_PRECEDING_COMMANDS.has(parts.cmdWord)
  ) {
    return false;
  }

  if (parts.cmdWord === 'cd') {
    let idx = 0;
    while (idx < parts.args.length) {
      const arg = parts.args[idx]!;
      if (arg === '--') {
        idx++;
        break;
      }
      if (arg === '-L') {
        idx++;
        continue;
      }
      // Reject `-P` (physical symlink resolution can escape lexical `..`) and
      // any unknown flags.
      if (arg.startsWith('-')) return false;
      break;
    }
    // Require a single static non-tilde target; bare `cd` / `cd -` bail out.
    if (idx !== parts.args.length - 1) return false;
    const target = parts.args[idx]!;
    if (!target || target === '-' || target.startsWith('~')) return false;
    const nextCwds: string[] = [];
    for (const cwd of trackedCwds) {
      nextCwds.push(path.posix.resolve(cwd, target));
    }
    for (const next of nextCwds) {
      trackedCwds.add(next);
      if (trackedCwds.size > MAX_TRACKED_CWDS) return false;
    }
  }

  return true;
}

function isSafeDataSinkSegment(
  segment: string,
  trackedCwds: ReadonlySet<string>,
): boolean {
  const parts = parseSimpleSegment(segment);
  if (
    !parts ||
    parts.cmdQuoted ||
    parts.cmdWord.includes('=') ||
    !PURE_DATA_SINK_COMMANDS.has(parts.cmdWord)
  ) {
    return false;
  }

  for (const cwd of trackedCwds) {
    if (isDevOrProcCwd(cwd)) return false;
  }

  for (const token of [...parts.redirectTargets, ...parts.args]) {
    if (token.startsWith('~')) return false;
    if (token.startsWith('/')) {
      if (isDevFdOrProcPath(token)) return false;
    } else {
      for (const cwd of trackedCwds) {
        if (isDevFdOrProcPath(path.posix.resolve(cwd, token))) {
          return false;
        }
      }
    }
  }

  return true;
}

/**
 * Partition a Bash `run_shell_command` containing strictly verified,
 * quoted-delimiter data-sink heredocs (`cat <<'EOF' > file`, `tee file <<'EOF'`)
 * into outer commands + raw heredoc bodies.
 *
 * Returns `null` on any executed heredoc (`bash <<'EOF'`, pipes), unquoted
 * heredoc (`<<EOF`), expansion/escape, non-allowlisted preceding command, or
 * `/dev/fd` / `/proc` target so those stay on the conservative fallback path.
 */
export function partitionDataSinkHeredocs(
  command: string,
  toolName: string,
  baseCwd: string,
): DataSinkHeredocPartition | null {
  if (
    toolName !== 'run_shell_command' ||
    getShellConfiguration().shell !== 'bash' ||
    !command.includes('<<') ||
    !command.includes('\n')
  ) {
    return null;
  }

  // In Bash, `\r` is an ordinary word character rather than whitespace or a
  // line ending (so `EOF\r` does not close `<<'EOF'` and `echo hi >\r\n`
  // targets a file named `\r`). Keep all `\r`-bearing commands on the
  // conservative fallback so `CR_IS_WHOLE_REDIRECT_TARGET` stays intact.
  if (command.includes('\r')) {
    return null;
  }

  const lines = command.split('\n');
  const trackedCwds = new Set<string>([path.posix.normalize(baseCwd || '/')]);
  const outerCommands: string[] = [];
  const outerWithoutBodiesLines: string[] = [];
  const bodies: string[] = [];
  let allPrecedingSafe = true;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    if (!trimBashSpaces(line)) {
      outerWithoutBodiesLines.push(line);
      continue;
    }

    const scanned = scanOuterLine(line);
    if (!scanned) return null;

    if (scanned.heredoc !== null) {
      if (!allPrecedingSafe || scanned.segments.length === 0) {
        return null;
      }
      for (let s = 0; s < scanned.segments.length - 1; s++) {
        if (!isSafePrecedingSegment(scanned.segments[s]!, trackedCwds)) {
          return null;
        }
      }
      const sinkSeg = scanned.segments[scanned.segments.length - 1]!;
      if (!isSafeDataSinkSegment(sinkSeg, trackedCwds)) {
        return null;
      }

      // Consume heredoc body until the matching closing delimiter line.
      const { delim, stripTabs } = scanned.heredoc;
      const bodyLines: string[] = [];
      let closed = false;
      for (lineIdx = lineIdx + 1; lineIdx < lines.length; lineIdx++) {
        const bodyLine = lines[lineIdx]!;
        bodyLines.push(bodyLine);
        const candidate = stripTabs ? bodyLine.replace(/^\t+/, '') : bodyLine;
        if (candidate === delim) {
          closed = true;
          break;
        }
      }
      if (!closed) return null;

      outerCommands.push(...scanned.segments);
      outerWithoutBodiesLines.push(line, delim);
      bodies.push(bodyLines.join('\n'));
      continue;
    }

    // Non-heredoc outer line: may precede a heredoc or trail after one.
    if (allPrecedingSafe) {
      for (const seg of scanned.segments) {
        if (!isSafePrecedingSegment(seg, trackedCwds)) {
          allPrecedingSafe = false;
          break;
        }
      }
    }
    if (bodies.length === 0 && !allPrecedingSafe) {
      return null;
    }
    outerCommands.push(...scanned.segments);
    outerWithoutBodiesLines.push(line);
  }

  if (bodies.length === 0 || outerCommands.length === 0) {
    return null;
  }

  return {
    outerCommands,
    outerWithoutBodies: outerWithoutBodiesLines.join('\n'),
    bodies,
  };
}
