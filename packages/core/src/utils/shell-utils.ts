/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AnyDeclarativeTool, AnyToolInvocation } from '../tools/tools.js';
import type { Config } from '../config/config.js';
import os from 'node:os';
import path from 'node:path';
import { parse, quote } from 'shell-quote';
import { isTool } from './is-tool.js';
import { isShellCommandReadOnly } from './shellReadOnlyChecker.js';
import {
  getShellReadContextChange,
  isShellDirectoryContext,
  isShellOutputWithoutPaths,
} from './shellAstParser.js';
import {
  execFile,
  execFileSync,
  type ExecFileOptions,
} from 'node:child_process';
import { accessSync, constants as fsConstants } from 'node:fs';
import { resolveWorkspacePath } from './workspaceContext.js';
import {
  envSplitStringCommand,
  getShellPrefixCommand,
  SHELL_ASSIGNMENT_PREFIX,
} from './shell-command-prefixes.js';
import { ShellCommentContext } from './shell-comment-context.js';

const SHELL_TOOL_NAMES = ['run_shell_command', 'ShellTool'];

/**
 * Checks if a tool invocation matches any of a list of patterns.
 *
 * @param toolOrToolName The tool object or the name of the tool being invoked.
 * @param invocation The invocation object for the tool.
 * @param patterns A list of patterns to match against.
 *   Patterns can be:
 *   - A tool name (e.g., "ReadFileTool") to match any invocation of that tool.
 *   - A tool name with a prefix (e.g., "ShellTool(git status)") to match
 *     invocations where the arguments start with that prefix.
 * @returns True if the invocation matches any pattern, false otherwise.
 */
export function doesToolInvocationMatch(
  toolOrToolName: AnyDeclarativeTool | string,
  invocation: AnyToolInvocation,
  patterns: string[],
): boolean {
  let toolNames: string[];
  if (isTool(toolOrToolName)) {
    toolNames = [toolOrToolName.name, toolOrToolName.constructor.name];
  } else {
    toolNames = [toolOrToolName as string];
  }

  if (toolNames.some((name) => SHELL_TOOL_NAMES.includes(name))) {
    toolNames = [...new Set([...toolNames, ...SHELL_TOOL_NAMES])];
  }

  for (const pattern of patterns) {
    const openParen = pattern.indexOf('(');

    if (openParen === -1) {
      // No arguments, just a tool name
      if (toolNames.includes(pattern)) {
        return true;
      }
      continue;
    }

    const patternToolName = pattern.substring(0, openParen);
    if (!toolNames.includes(patternToolName)) {
      continue;
    }

    if (!pattern.endsWith(')')) {
      continue;
    }

    const argPattern = pattern.substring(openParen + 1, pattern.length - 1);

    if (
      'command' in invocation.params &&
      toolNames.includes('run_shell_command')
    ) {
      const argValue = String(
        (invocation.params as { command: string }).command,
      );
      if (argValue === argPattern || argValue.startsWith(argPattern + ' ')) {
        return true;
      }
    }
  }

  return false;
}

/**
 * An identifier for the shell type.
 */
export type ShellType = 'cmd' | 'powershell' | 'bash';

/**
 * Defines the configuration required to execute a command string within a specific shell.
 */
export interface ShellConfiguration {
  /** The path or name of the shell executable (e.g., 'bash', 'cmd.exe'). */
  executable: string;
  /**
   * The arguments required by the shell to execute a subsequent string argument.
   */
  argsPrefix: string[];
  /** An identifier for the shell type. */
  shell: ShellType;
}

let cachedBashPath: string | undefined;
const ENV_ASSIGNMENT_REGEX = SHELL_ASSIGNMENT_PREFIX;

/**
 * Attempts to find the Git Bash executable path on Windows.
 * Checks common installation locations and PATH.
 * @returns The path to bash.exe if found, or 'bash' as fallback.
 */
function findGitBashPath(): string {
  // Return cached result if available
  if (cachedBashPath) {
    return cachedBashPath;
  }

  // Search in PATH directories
  const pathEnv = process.env['PATH'] || '';
  const pathDirs = pathEnv.split(path.delimiter).filter(Boolean);

  for (const dir of pathDirs) {
    const bashPath = path.join(dir, 'bash.exe');
    try {
      accessSync(bashPath, fsConstants.X_OK);
      cachedBashPath = bashPath;
      return bashPath;
    } catch {
      // Continue searching
    }
  }

  // Check common Git Bash installation locations
  const commonPaths = [
    path.join('C:', 'Program Files', 'Git', 'bin', 'bash.exe'),
    path.join('C:', 'Program Files', 'Git', 'usr', 'bin', 'bash.exe'),
    path.join('C:', 'Program Files (x86)', 'Git', 'bin', 'bash.exe'),
    path.join('C:', 'Program Files (x86)', 'Git', 'usr', 'bin', 'bash.exe'),
    path.join(
      process.env['ProgramFiles'] || path.join('C:', 'Program Files'),
      'Git',
      'bin',
      'bash.exe',
    ),
    path.join(
      process.env['ProgramFiles(x86)'] ||
        path.join('C:', 'Program Files (x86)'),
      'Git',
      'bin',
      'bash.exe',
    ),
  ];

  for (const bashPath of commonPaths) {
    try {
      accessSync(bashPath, fsConstants.X_OK);
      cachedBashPath = bashPath;
      return bashPath;
    } catch {
      // Continue searching
    }
  }

  // Fallback to 'bash' and let the system handle it
  cachedBashPath = 'bash';
  return 'bash';
}

/**
 * Determines the appropriate shell configuration for the current platform.
 *
 * This ensures we can execute command strings predictably and securely across platforms
 * using the `spawn(executable, [...argsPrefix, commandString], { shell: false })` pattern.
 *
 * @returns The ShellConfiguration for the current environment.
 */
export function getShellConfiguration(): ShellConfiguration {
  if (isWindows()) {
    // Detect Git Bash / MSYS2 / MinTTY environments
    // These environments should use bash instead of cmd/PowerShell
    const msystem = process.env['MSYSTEM'];
    const term = process.env['TERM'] || '';
    const isGitBash =
      msystem?.startsWith('MINGW') ||
      msystem?.startsWith('MSYS') ||
      term.includes('msys') ||
      term.includes('cygwin');

    if (isGitBash) {
      return {
        executable: findGitBashPath(),
        argsPrefix: ['-c'],
        shell: 'bash',
      };
    }

    const comSpec = process.env['ComSpec'] || 'cmd.exe';
    const executable = comSpec.toLowerCase();

    if (
      executable.endsWith('powershell.exe') ||
      executable.endsWith('pwsh.exe')
    ) {
      // For PowerShell, the arguments are different.
      // -NoProfile: Speeds up startup.
      // -Command: Executes the following command.
      return {
        executable: comSpec,
        argsPrefix: ['-NoProfile', '-Command'],
        shell: 'powershell',
      };
    }

    // Default to cmd.exe for anything else on Windows.
    // Flags for CMD:
    // /d: Skip execution of AutoRun commands.
    // /s: Modifies the treatment of the command string (important for quoting).
    // /c: Carries out the command specified by the string and then terminates.
    return {
      executable: comSpec,
      argsPrefix: ['/d', '/s', '/c'],
      shell: 'cmd',
    };
  }

  // Unix-like systems (Linux, macOS)
  return { executable: 'bash', argsPrefix: ['-c'], shell: 'bash' };
}

/**
 * Export the platform detection constant for use in process management (e.g., killing processes).
 */
export const isWindows = () => os.platform() === 'win32';

/**
 * The name the model should see for a shell: the executable a command
 * actually runs under, not the platform's usual shell. PowerShell is named by
 * its real executable so `pwsh` is not described as Windows PowerShell 5.1.
 */
export function getShellDisplayName({
  executable,
  shell,
}: ShellConfiguration): string {
  switch (shell) {
    case 'cmd':
      return 'cmd.exe';
    case 'powershell': {
      const basename = path.win32.basename(executable).toLowerCase();
      return basename === 'pwsh.exe' ? 'pwsh.exe' : 'powershell.exe';
    }
    case 'bash':
      return 'bash';
    default: {
      const _exhaustive: never = shell;
      return _exhaustive;
    }
  }
}

/**
 * Escapes a string so that it can be safely used as a single argument
 * in a shell command, preventing command injection.
 *
 * @param arg The argument string to escape.
 * @param shell The type of shell the argument is for.
 * @returns The shell-escaped string.
 */
export function escapeShellArg(arg: string, shell: ShellType): string {
  if (!arg) {
    return '';
  }

  switch (shell) {
    case 'powershell':
      // For PowerShell, wrap in single quotes and escape internal single quotes by doubling them.
      return `'${arg.replace(/'/g, "''")}'`;
    case 'cmd':
      // Simple Windows escaping for cmd.exe: wrap in double quotes and escape inner double quotes.
      return `"${arg.replace(/"/g, '""')}"`;
    case 'bash':
    default:
      // POSIX shell escaping using shell-quote.
      return quote([arg]);
  }
}

/**
 * Trim Bash's separator spaces and tabs in linear time while preserving word
 * characters that JavaScript treats as whitespace.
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

/**
 * Splits a shell command into a list of individual commands, respecting quotes.
 * This is used to separate chained commands (e.g., using &&, ||, ;).
 * @param command The shell command string to parse
 * @param trimPart Which whitespace to remove at each segment boundary
 * @returns An array of individual command strings
 */
export function splitCommands(
  command: string,
  trimPart: (part: string) => string = (part) => part.trim(),
): string[] {
  const commands: string[] = [];
  let currentCommand = '';
  const finishPart = () => {
    commands.push(trimPart(currentCommand));
    currentCommand = '';
  };
  let inSingleQuotes = false;
  let inDoubleQuotes = false;
  let inBackticks = false;
  let substitutionDepth = 0;
  // Quote state of each enclosing level, saved on `$(` and restored on the
  // matching `)`, so a substitution body's quotes cannot leak outwards and the
  // surrounding quotes cannot mask the body's closing paren.
  const quoteStack: Array<{ single: boolean; double: boolean }> = [];
  let i = 0;

  const previousNonWhitespaceChar = (index: number): string | undefined => {
    for (let j = index - 1; j >= 0; j--) {
      const ch = command[j];
      if (ch && !/\s/.test(ch)) {
        return ch;
      }
    }
    return undefined;
  };

  while (i < command.length) {
    const char = command[i];
    const nextChar = command[i + 1];

    if (!inSingleQuotes && char === '\\' && nextChar === '\n') {
      i += 2;
      continue;
    }

    // Inside single quotes the shell treats a backslash as a literal
    // character — it escapes nothing, so `'a\'` closes the quote. Consuming
    // the following character here would keep the parser "inside" the quote
    // and swallow every separator to the end of the line, hiding whole
    // commands from the permission checks that consume these segments.
    if (!inSingleQuotes && char === '\\' && i < command.length - 1) {
      currentCommand += char + command[i + 1];
      i += 2;
      continue;
    }

    if (!inSingleQuotes && char === '`') {
      inBackticks = !inBackticks;
    } else if (
      !inSingleQuotes &&
      !inBackticks &&
      char === '$' &&
      nextChar === '('
    ) {
      // A substitution body is quoted independently of its surroundings, so
      // save the enclosing quote state and start the body unquoted. `"$(...)"`
      // is the common case: the double quote belongs to the outer command and
      // must not make the body's `)` look quoted.
      quoteStack.push({ single: inSingleQuotes, double: inDoubleQuotes });
      inSingleQuotes = false;
      inDoubleQuotes = false;
      substitutionDepth++;
      currentCommand += '$(';
      i += 2;
      continue;
    } else if (
      !inBackticks &&
      substitutionDepth > 0 &&
      char === ')' &&
      !inSingleQuotes &&
      !inDoubleQuotes
    ) {
      // A quoted `)` inside the body is data, not the closing paren. Closing
      // on it ended the substitution early and left the body's closing quote
      // to flip the parser into "in quote" state, which then swallowed every
      // separator to the end of the line -- so `echo $(echo ')') ; rm -rf x`
      // came back as one segment with `rm` nowhere in it.
      const enclosing = quoteStack.pop();
      inSingleQuotes = enclosing?.single ?? false;
      inDoubleQuotes = enclosing?.double ?? false;
      substitutionDepth--;
    } else if (!inBackticks && char === "'" && !inDoubleQuotes) {
      // Tracked at every depth, not just the top level: without this the
      // quotes inside a substitution body are invisible and the `)` guard
      // above has nothing to test.
      inSingleQuotes = !inSingleQuotes;
    } else if (!inBackticks && char === '"' && !inSingleQuotes) {
      inDoubleQuotes = !inDoubleQuotes;
    }

    if (
      !inSingleQuotes &&
      !inDoubleQuotes &&
      !inBackticks &&
      substitutionDepth === 0
    ) {
      if (
        (char === '&' && nextChar === '&') ||
        (char === '|' && (nextChar === '|' || nextChar === '&'))
      ) {
        finishPart();
        i++; // Skip the next character
      } else if (char === ';') {
        finishPart();
      } else if (char === '&') {
        const prevChar = previousNonWhitespaceChar(i);
        if (prevChar === '>' || prevChar === '<' || nextChar === '>') {
          currentCommand += char;
        } else {
          finishPart();
        }
      } else if (char === '|') {
        const prevChar = previousNonWhitespaceChar(i);
        if (prevChar === '>') {
          currentCommand += char;
        } else {
          finishPart();
        }
      } else if (char === '\r' && nextChar === '\n') {
        // Windows-style \r\n newline - treat as command separator
        finishPart();
        i++; // Skip the \n
      } else if (char === '\n') {
        // Unix-style \n newline - treat as command separator
        finishPart();
      } else {
        currentCommand += char;
      }
    } else {
      currentCommand += char;
    }
    i++;
  }

  finishPart();
  return commands.filter(Boolean); // Filter out any empty strings
}

/**
 * A parameter expansion standing in command position — `$VAR`, `"$VAR"`,
 * `${VAR}`, `"${VAR:-default}"`, `${VAR-default}` — resolved the way the shell
 * will resolve it at execution time.
 *
 * Without this, such a command had NO identifiable root: the tokenizer turns
 * the expansion into a non-string (or empty) token, `getCommandRoot` returns
 * undefined, and the shell tool hard-refuses the command before any approval
 * mode is consulted — including YOLO. Dogfooded live: the bundled /review
 * skill invokes every command as `"${QWEN_CODE_CLI:-qwen}" review …`, and each
 * run opened with "Could not identify command root to obtain permission from
 * user" until the model hand-resolved the variable itself.
 *
 * Resolution mirrors POSIX: `:-` substitutes the default when the variable is
 * unset OR empty; `-` only when unset. Quoting then decides what happens,
 * exactly as it does in the shell. A QUOTED expansion is one word: empty means
 * an empty command name, which has nothing to name and stays refusable. An
 * UNQUOTED expansion field-splits: an empty result is REMOVED and the next
 * token is the command (`$VAR printf OK` with VAR unset runs `printf`), and a
 * multi-word value's FIRST field is the command (`$VAR OK` with
 * VAR='/usr/bin/env printf' runs `env`). The environment consulted is this
 * process's own, which is what the spawned shell inherits.
 */
const PARAMETER_EXPANSION_COMMAND =
  /^("?)\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)([^}]*))?\}|([A-Za-z_][A-Za-z0-9_]*))\1$/;

function resolveLeadingParameterExpansion(command: string): string | undefined {
  let rest = command;
  // Leading env assignments come first (`FOO=1 "${BAR:-baz}" …`), exactly as
  // the plain-token path below skips them.
  while (true) {
    const t = takeLeadingToken(rest);
    if (!t || !isEnvAssignmentToken(t.token)) break;
    rest = t.rest;
  }
  const head = takeLeadingToken(rest);
  if (!head) return undefined;
  const m = PARAMETER_EXPANSION_COMMAND.exec(head.token);
  if (!m) return undefined;
  const quoted = m[1] === '"';
  const name = (m[2] ?? m[5]) as string;
  const op = m[3];
  const value = process.env[name];
  const useDefault =
    op === undefined ? false : op === ':-' ? !value : value === undefined;
  const resolved = useDefault
    ? stripSymmetricQuotes(m[4] ?? '').value
    : (value ?? '');
  if (quoted) {
    // One word, splitting suppressed — empty is an empty command name.
    return resolved || undefined;
  }
  // Unquoted: the shell field-splits the expansion before command lookup.
  const fields = resolved.split(/[ \t\n]+/).filter(Boolean);
  if (fields.length === 0) {
    // The empty expansion is removed; the command is whatever follows it.
    const next = head.rest.trim();
    return next ? getCommandRoot(next) : undefined;
  }
  return fields[0];
}

/**
 * Extracts the root command from a given shell command string.
 * Skips leading env var assignments (VAR=value) so that
 * `PYTHONPATH=/tmp python3 -c "..."` returns `python3`.
 */
export function getCommandRoot(command: string): string | undefined {
  const trimmedCommand = command.trim();
  if (!trimmedCommand) {
    return undefined;
  }

  const expanded = resolveLeadingParameterExpansion(trimmedCommand);
  if (expanded !== undefined) {
    return expanded.split(/[\\/]/).pop();
  }

  try {
    const tokens = parse(trimmedCommand).filter(
      (token): token is string => typeof token === 'string',
    );

    let idx = 0;
    while (idx < tokens.length && ENV_ASSIGNMENT_REGEX.test(tokens[idx]!)) {
      idx++;
    }

    const firstToken = tokens[idx];
    return firstToken ? firstToken.split(/[\\/]/).pop() : undefined;
  } catch {
    const match = trimmedCommand.match(/^"([^"]+)"|^'([^']+)'|^(\S+)/);
    if (match) {
      const commandRoot = match[1] || match[2] || match[3];
      if (commandRoot) {
        return commandRoot.split(/[\\/]/).pop();
      }
    }

    return undefined;
  }
}

export function getCommandRoots(command: string): string[] {
  if (!command) {
    return [];
  }
  return splitCommands(command)
    .map((c) => getCommandRoot(c))
    .filter((c): c is string => !!c);
}

/**
 * Trim the characters bash's lexer discards at a command edge — space, tab and
 * newline — plus a CR that is the first half of a CRLF pair. A lone CR is an
 * ordinary bash word character, as are VT, FF and NBSP, which
 * `String.prototype.trim` also strips; that deleted a redirection target before
 * op extraction (#11865).
 *
 * Two pointers rather than a `$`-anchored `g` regex: with the `g` flag the
 * engine retries the end-anchored alternative at every index, and inside an
 * interior whitespace run the greedy `+` unwinds one character at a time, so
 * the regex is quadratic there (~1.4 s at a 40 k run, ~3.2 s at 64 k) —
 * synchronously, on model-controlled input, inside the permission gate.
 */
export function trimBashEdgeSeparators(command: string): string {
  let start = 0;
  let end = command.length;
  while (start < end) {
    const ch = command[start]!;
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      start++;
      continue;
    }
    if (ch === '\r' && command[start + 1] === '\n') {
      start++;
      continue;
    }
    break;
  }
  while (end > start) {
    const ch = command[end - 1]!;
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      end--;
      continue;
    }
    if (ch === '\r' && command[end] === '\n') {
      end--;
      continue;
    }
    break;
  }
  return command.slice(start, end);
}

const ANSI_C_SIMPLE: Record<string, string> = {
  a: '\x07',
  b: '\b',
  e: '\x1b',
  E: '\x1b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '?': '?',
};

/**
 * Decode one ANSI-C (`$'…'`) escape at `index`, or null when the backslash
 * starts no escape bash knows (bash then keeps it literal). Shared with the
 * shell-semantics tokenizer, which imports this module already.
 */
export function decodeAnsiCEscape(
  body: string,
  index: number,
): { bytes: number[]; length: number } | null {
  if (body[index] !== '\\' || index + 1 >= body.length) return null;
  const next = body[index + 1]!;
  const simple = ANSI_C_SIMPLE[next];
  if (simple !== undefined)
    return { bytes: [...Buffer.from(simple)], length: 2 };
  if (next === 'x' || next === 'u' || next === 'U') {
    const max = next === 'x' ? 2 : next === 'u' ? 4 : 8;
    const digits = new RegExp(`^[0-9a-fA-F]{1,${max}}`).exec(
      body.slice(index + 2),
    )?.[0];
    if (digits) {
      const code = parseInt(digits, 16);
      const length = 2 + digits.length;
      if (next === 'x') return { bytes: [code], length };
      const encoded = encodeUtf8CodePoint(code);
      // Beyond the four-byte form bash's spelling is uncertain; keep the
      // escape literal instead of throwing out of the permission guard.
      if (encoded === null) {
        return {
          bytes: [...Buffer.from(body.slice(index, index + length))],
          length,
        };
      }
      return { bytes: encoded, length };
    }
  }
  // `\c` needs an operand letter; at the end of the word (or right before the
  // closing quote of the raw command) bash keeps it literal. Consuming the
  // closing quote as the operand would swallow the rest of the command line.
  if (next === 'c' && index + 2 < body.length && body[index + 2] !== "'") {
    return {
      bytes: [
        body[index + 2] === '?'
          ? 0x7f
          : body[index + 2]!.toUpperCase().charCodeAt(0) & 0x1f,
      ],
      length: body[index + 2] === '\\' && body[index + 3] === '\\' ? 4 : 3,
    };
  }
  if (next >= '0' && next <= '7') {
    const digits = /^[0-7]{1,3}/.exec(body.slice(index + 1))![0];
    return {
      bytes: [parseInt(digits, 8) & 0xff],
      length: 1 + digits.length,
    };
  }
  return null;
}

/**
 * True when `text` holds an ANSI-C `$'…'` escape whose parsed value cannot
 * be assumed to match bash's bytes. Byte-valued escapes ≥ 0x80 can differ,
 * and `\u`/`\U` output depends on the shell locale and can encode surrogate
 * code points differently. Consumers must fail closed on these forms.
 */
export function hasByteValuedAnsiCEscape(text: string): boolean {
  for (let index = 0; index + 1 < text.length; index++) {
    if (text[index] !== '$' || text[index + 1] !== "'") continue;
    index += 2;
    while (index < text.length && text[index] !== "'") {
      if (text[index] !== '\\') {
        index++;
        continue;
      }
      const escape = decodeAnsiCEscape(text, index);
      if (escape === null) {
        index += 2;
        continue;
      }
      const marker = text[index + 1]!;
      if (marker === 'u' || marker === 'U') {
        return true;
      } else if (marker === 'x') {
        if (escape.bytes[0]! >= 0x80) return true;
      } else if (marker >= '0' && marker <= '7') {
        // Both decoders mask to a byte, so compare the resulting byte:
        // `\477` agrees on `?`, while `\600` differs from U+0080.
        const digits = /^[0-7]{1,3}/.exec(text.slice(index + 1))![0];
        if ((parseInt(digits, 8) & 0xff) >= 0x80) return true;
      }
      index += escape.length;
    }
  }
  return false;
}

/**
 * UTF-8 encode a numeric code point, including the surrogate range and the
 * 0x110000–0x1FFFFF range bash still writes in the four-byte form.
 */
function encodeUtf8CodePoint(code: number): number[] | null {
  if (code <= 0x7f) return [code];
  if (code <= 0x7ff) {
    return [0xc0 | (code >> 6), 0x80 | (code & 0x3f)];
  }
  if (code <= 0xffff) {
    return [
      0xe0 | (code >> 12),
      0x80 | ((code >> 6) & 0x3f),
      0x80 | (code & 0x3f),
    ];
  }
  if (code <= 0x1fffff) {
    return [
      0xf0 | (code >> 18),
      0x80 | ((code >> 12) & 0x3f),
      0x80 | ((code >> 6) & 0x3f),
      0x80 | (code & 0x3f),
    ];
  }
  return null;
}

/**
 * Decode ANSI-C bytes. Invalid UTF-8 becomes one lone low surrogate per byte
 * (`surrogateescape`), so two different byte paths never collapse into the
 * same string and the bytes stay recoverable.
 */
export function decodeAnsiCBytes(bytes: number[]): string {
  let text = '';
  for (let index = 0; index < bytes.length;) {
    const first = bytes[index]!;
    if (first < 0x80) {
      text += String.fromCharCode(first);
      index++;
      continue;
    }
    let length = 0;
    let code = 0;
    if (first >= 0xc2 && first <= 0xdf) {
      length = 2;
      code = first & 0x1f;
    } else if (first >= 0xe0 && first <= 0xef) {
      length = 3;
      code = first & 0x0f;
    } else if (first >= 0xf0 && first <= 0xf4) {
      length = 4;
      code = first & 0x07;
    }
    let valid = length > 0 && index + length <= bytes.length;
    for (let offset = 1; valid && offset < length; offset++) {
      const next = bytes[index + offset]!;
      if ((next & 0xc0) !== 0x80) valid = false;
      else code = (code << 6) | (next & 0x3f);
    }
    if (
      valid &&
      ((length === 3 && code < 0x800) ||
        (length === 4 && code < 0x10000) ||
        code > 0x10ffff ||
        (code >= 0xd800 && code <= 0xdfff))
    ) {
      valid = false;
    }
    if (!valid) {
      text += String.fromCharCode(0xdc00 + first);
      index++;
      continue;
    }
    text += String.fromCodePoint(code);
    index += length;
  }
  return text;
}

/**
 * Decode a whole ANSI-C word body. A NUL ends the word bash builds:
 * `$'--\0x'` is the word `--`; the rest of the segment is dropped.
 */
function decodeAnsiCWord(body: string): string {
  const bytes: number[] = [];
  for (let index = 0; index < body.length; index++) {
    const escape = decodeAnsiCEscape(body, index);
    if (!escape) {
      const literal = String.fromCodePoint(body.codePointAt(index)!);
      for (const byte of Buffer.from(literal)) bytes.push(byte);
      index += literal.length - 1;
      continue;
    }
    if (escape.bytes.includes(0)) break;
    for (const byte of escape.bytes) bytes.push(byte);
    index += escape.length - 1;
  }
  return decodeAnsiCBytes(bytes);
}

/**
 * The word a token denotes once the shell removes its quoting, so `'--'`,
 * `"--"`, `\--`, `$'--'`, `$'\x2d\x2d'` and `-'-'` all read as `--`.
 * Expansion syntax stays literal text and sets `hasExpansion`; such a word
 * is not a resolved terminator. Returns null on an unterminated quote.
 * Locale quoting `$"…"` does NOT decode ANSI-C escapes (bash runs a program
 * literally named `x2dx2d` for `$"\x2d\x2d"`), so it reads like a
 * double-quoted word.
 */
function shellWordQuoteRemoval(
  token: string,
): { text: string; hasExpansion: boolean } | null {
  let out = '';
  let hasExpansion = false;
  let i = 0;
  const n = token.length;
  while (i < n) {
    const ch = token[i]!;
    if (ch === "'") {
      const close = token.indexOf("'", i + 1);
      if (close === -1) return null;
      out += token.slice(i + 1, close);
      i = close + 1;
      continue;
    }
    if (ch === '\\' && i + 1 < n) {
      if (token[i + 1] === '\n') {
        i += 2;
        continue;
      }
      out += token[i + 1];
      i += 2;
      continue;
    }
    // `\`+newline is removed before the shell lexes, so `$\<newline>'…'` is
    // still an ANSI-C word (`sh -c $\<newline>'cat > /etc/motd'` runs it).
    let dollarAt = i + 1;
    while (ch === '$' && token.startsWith('\\\n', dollarAt)) dollarAt += 2;
    if (ch === '$' && dollarAt < n && token[dollarAt] === "'") {
      let j = dollarAt + 1;
      let body = '';
      while (j < n) {
        if (token[j] === '\\' && j + 1 < n) {
          body += token.slice(j, j + 2);
          j += 2;
          continue;
        }
        if (token[j] === "'") break;
        body += token[j];
        j++;
      }
      if (j >= n) return null;
      out += decodeAnsiCWord(body);
      i = j + 1;
      continue;
    }
    if (ch === '"') {
      i++;
      let closed = false;
      while (i < n) {
        const c = token[i]!;
        if (c === '"') {
          closed = true;
          i++;
          break;
        }
        if (c === '\\' && i + 1 < n) {
          const next = token[i + 1]!;
          if (next === '$' || next === '`' || next === '"' || next === '\\') {
            out += next;
            i += 2;
            continue;
          }
          if (next === '\n') {
            i += 2;
            continue;
          }
          out += c;
          i++;
          continue;
        }
        if (c === '$' || c === '`') hasExpansion = true;
        out += c;
        i++;
      }
      if (!closed) return null;
      continue;
    }
    if (ch === '$') {
      if (token[dollarAt] === '"') {
        i = dollarAt;
        continue;
      }
      hasExpansion = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '`') {
      hasExpansion = true;
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return { text: out, hasExpansion };
}

/**
 * The word the shell hands a consumer: quote removal plus ANSI-C decoding
 * when the whole word is static. A word carrying an expansion keeps its
 * quote-stripped spelling.
 */
function resolveShellWord(token: string): string {
  const removed = shellWordQuoteRemoval(token);
  return removed !== null && !removed.hasExpansion
    ? removed.text
    : stripSymmetricQuotes(token).value;
}

/**
 * The words an unquoted top-level `{a,b}` word expands to, or null when the
 * word is not a brace list. Bash expands braces before it hands the words to
 * the shell, so `{--,'script'}` is the terminator `--` plus the script.
 */
function braceAlternatives(token: string): string[] | null {
  if (!token.startsWith('{') || !token.endsWith('}')) return null;
  const body = token.slice(1, -1);
  const parts: string[] = [];
  let start = 0;
  let quote: '"' | "'" | '' = '';
  let escaped = false;
  for (let index = 0; index < body.length; index++) {
    const char = body[index]!;
    if (quote === "'") {
      if (char === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quote = '';
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    // A nested list keeps its literal spelling; do not guess its expansion.
    if (char === '{' || char === '}') return null;
    if (char === ',') {
      parts.push(body.slice(start, index));
      start = index + 1;
    }
  }
  if (parts.length === 0) return null;
  parts.push(body.slice(start));
  return parts;
}

/**
 * True when the word right after `-c` is the option terminator `--` in any
 * quoting bash resolves to that word, including ANSI-C escapes and a NUL
 * truncation (`$'--\0x'`) or a brace list whose first word is `--`
 * (`{--,'script'}`). A word carrying an expansion is not a resolved
 * terminator; it keeps the base reading as the payload word.
 */
function isOptionTerminatorWord(token: string): boolean {
  const removed = shellWordQuoteRemoval(token);
  if (removed === null || removed.hasExpansion) return false;
  if (removed.text === '--') return true;
  const first = braceAlternatives(token)?.[0];
  return first !== undefined && isOptionTerminatorWord(first);
}

/**
 * The rest after a `-c` option terminator, or null when the first word is
 * not a resolved `--` or no payload word follows it (a flag-only wrapper
 * keeps the base reading so the cron gate keeps refusing it).
 */
function restAfterOptionTerminator(rest: string): string | null {
  const terminator = takeLeadingToken(rest);
  if (!terminator) return null;
  const removed = shellWordQuoteRemoval(terminator.token);
  const alternatives =
    removed !== null && !removed.hasExpansion
      ? braceAlternatives(terminator.token)
      : null;
  if (alternatives && isOptionTerminatorWord(alternatives[0]!)) {
    const payload = alternatives[1];
    if (payload === undefined || payload === '') return null;
    return `${payload} ${terminator.rest}`;
  }
  if (!isOptionTerminatorWord(terminator.token)) return null;
  return takeLeadingToken(terminator.rest) ? terminator.rest : null;
}

const PLAIN_SHELL_SCRIPT =
  /^\s*(?:\/(?:usr\/)?bin\/)?(?:ba)?sh\s+-l?c\s+(?:'([^']*)'|"([^"\\$`]*)")\s*$/;

/**
 * The script of a plain `bash -c '...'`, which can be checked like a command.
 * Any other wrapper is returned as it is and asks: a variable, an option or
 * another shell can change what the script reads, and more may follow it.
 */
export function unwrapPlainShell(command: string): string {
  const match = PLAIN_SHELL_SCRIPT.exec(command);
  return match?.[1] ?? match?.[2] ?? command;
}

export function stripShellCommandNegation(command: string): string {
  return command.replace(/^(?:[ \t]*![ \t]+)+/, '');
}

/** Remove transparent prefixes while retaining the shell payload's quoting. */
export function stripShellCommandPrefixes(
  command: string,
  restrictive = false,
  environment?: { homeUnknown: boolean },
): string | undefined {
  const words: string[] = [];
  const tails: string[] = [];
  let rest = trimBashEdgeSeparators(stripShellCommandNegation(command));
  while (true) {
    const word = takeLeadingToken(rest);
    if (!word) break;
    tails.push(rest);
    words.push(resolveShellWord(word.token));
    rest = word.rest;
  }
  let start = 0;
  while (words[start] && isEnvAssignmentToken(words[start]!)) start++;
  for (;;) {
    if (takeLeadingToken(tails[start] ?? '')?.token === '!') {
      if (!restrictive) return undefined;
      start++;
      continue;
    }
    const prefix = getShellPrefixCommand(words, start);
    if (prefix?.homeRemoved && environment) environment.homeUnknown = true;
    if (prefix?.hasUnsupportedOption && !restrictive) return undefined;
    if (prefix?.splitString !== undefined) {
      return envSplitStringCommand(
        prefix.splitString,
        words.slice(prefix.commandIndex),
      );
    }
    if (prefix === undefined || prefix.commandIndex >= words.length) break;
    start = prefix.commandIndex;
  }
  return tails[start]?.trimStart() ?? trimBashEdgeSeparators(command);
}

/** Shell programs that the operation tracker cannot inspect. */
export function hasUnmodeledShellCommandString(command: string): boolean {
  const head = takeLeadingToken(command);
  if (!head) return false;
  const name = getShellWrapperBase(resolveShellWord(head.token));
  if (name === 'busybox') {
    const applet = takeLeadingToken(head.rest);
    return !applet || resolveShellWord(applet.token) !== 'echo';
  }
  // These dispatchers can run another program with untracked argv, cwd,
  // namespace or startup code. Their payload is not a transparent prefix.
  if (
    [
      'taskset',
      'chroot',
      'flock',
      'setpriv',
      'unshare',
      'prlimit',
      'chrt',
      'watch',
      'script',
    ].includes(name ?? '')
  ) {
    return true;
  }
  // Recognize shell families, including restricted/ksh variants, without
  // treating arbitrary programs' -c as shell code.
  if (
    !/^(?:r?(?:ba|z|k)?sh(?:93)?|[om]ksh|pdksh|yash|dash|ash|msh|hush|fish|t?csh)(?:\.exe)?$/.test(
      name ?? '',
    )
  ) {
    return false;
  }
  const modeledCommandString = isKnownMonitorWrapperToken(head.token);
  let rest = head.rest;
  for (;;) {
    const token = takeLeadingToken(rest);
    // No script argument means that stdin is a program, including a pipe or
    // an outer input redirect. A script filename is likewise uninspected.
    if (!token) return true;
    const word = resolveShellWord(token.token);
    if (word === '--version' || word === '--help') return false;
    // Only options that keep the same explicit command string are transparent.
    // Startup files, option operands and unknown shell flags require review.
    if (
      !['--noprofile', '--norc'].includes(word) &&
      !/^-[cefnuvx]+$/.test(word) &&
      !/^\+[efnuvx]+$/.test(word)
    ) {
      return true;
    }
    if (isMonitorCommandMarker(head.token, word)) {
      const payload = takeLeadingToken(token.rest);
      if (
        payload &&
        !isOptionTerminatorWord(payload.token) &&
        /^[-+]/.test(resolveShellWord(payload.token))
      ) {
        // Bash continues parsing options after -c, before the script word.
        return true;
      }
      return (
        !modeledCommandString || stripShellWrapper(command) === command.trim()
      );
    }
    rest = token.rest;
  }
}

export function stripShellWrapper(
  command: string,
  literalPayloadOnly = false,
): string {
  const trimmed = trimBashEdgeSeparators(command);
  let rest = trimmed;

  // Skip leading env assignments (e.g. `FOO=bar bash -c '...'`)
  while (true) {
    const token = takeLeadingToken(rest);
    if (!token || !isEnvAssignmentToken(token.token)) break;
    rest = token.rest;
  }

  // Check for a known shell wrapper (bash, sh, zsh, cmd.exe — with or
  // without absolute path like /bin/bash or /usr/bin/zsh).
  const wrapperToken = takeLeadingToken(rest);
  if (!wrapperToken || !isKnownMonitorWrapperToken(wrapperToken.token)) {
    return trimmed;
  }
  rest = wrapperToken.rest;

  // Consume wrapper flags (e.g. -e, -x, -o pipefail, -lc) until we
  // hit the -c / /c command marker.
  while (true) {
    const token = takeLeadingToken(rest);
    if (!token) return trimmed;

    if (isMonitorCommandMarker(wrapperToken.token, token.token)) {
      // `sh -c -- '…'` puts an option terminator before the command string;
      // reading it as the program handed the guard a lone `--` while bash
      // ran the next word. Every spelling of the same decoded word counts.
      // cmd/PowerShell have no option parser: `--` stays a literal program.
      let markerRest = token.rest;
      if (!shellWrapperCommandConsumesRest(wrapperToken.token)) {
        const afterTerminator = restAfterOptionTerminator(markerRest);
        if (afterTerminator !== null) {
          markerRest = afterTerminator;
        }
      }
      const commandToken = takeLeadingToken(markerRest);
      if (!commandToken) return trimmed;
      if (literalPayloadOnly) {
        const removed = shellWordQuoteRemoval(commandToken.token);
        if (
          removed === null ||
          removed.hasExpansion ||
          shellWrapperCommandConsumesRest(wrapperToken.token)
        ) {
          return trimmed;
        }
      }
      const { value, quote } = stripSymmetricQuotes(commandToken.token);
      // The resolved word, not its spelling: an ANSI-C or locale payload
      // (`$'cat > /etc/motd'`, `$"…"`) is the script bash runs, so the
      // operators and paths inside it stay visible to the callers.
      const innerCommand = shellWrapperCommandConsumesRest(wrapperToken.token)
        ? value
        : resolveShellWord(commandToken.token);
      if (!quote && shellWrapperCommandConsumesRest(wrapperToken.token)) {
        return markerRest.trimStart() || trimmed;
      }
      return innerCommand || trimmed;
    }

    // Non-wrapper-option token — not a wrapper.
    const normalized = getNormalizedShellToken(token.token);
    if (!isShellWrapperFlagToken(normalized)) {
      return trimmed;
    }

    rest = token.rest;
    if (shellWrapperFlagConsumesOperand(token.token)) {
      const operandToken = takeLeadingToken(rest);
      if (!operandToken) return trimmed;
      rest = operandToken.rest;
    }
  }
}

/**
 * The alternative reading of a wrapper whose `-c` payload word carries an
 * unresolvable expansion: the word may expand to the option terminator
 * (`sh -c $(printf -- --) 'pkill -f qwen'`), so the NEXT word is a script
 * bash can run. Returns that word's quote-removed text, or null when the
 * payload is readable, no next word exists, or the wrapper is cmd-style
 * (R7-9). The base reading of stripShellWrapper stays unchanged.
 */
function unresolvedWrapperAlternatePayload(command: string): string | null {
  const trimmed = trimBashEdgeSeparators(command);
  let rest = trimmed;
  while (true) {
    const token = takeLeadingToken(rest);
    if (!token || !isEnvAssignmentToken(token.token)) break;
    rest = token.rest;
  }
  const wrapperToken = takeLeadingToken(rest);
  if (!wrapperToken || !isKnownMonitorWrapperToken(wrapperToken.token)) {
    return null;
  }
  if (shellWrapperCommandConsumesRest(wrapperToken.token)) return null;
  rest = wrapperToken.rest;
  while (true) {
    const token = takeLeadingToken(rest);
    if (!token) return null;
    if (isMonitorCommandMarker(wrapperToken.token, token.token)) {
      const markerRest = restAfterOptionTerminator(token.rest) ?? token.rest;
      const payload = takeLeadingToken(markerRest);
      if (!payload) return null;
      const removed = shellWordQuoteRemoval(payload.token);
      if (removed === null || !removed.hasExpansion) return null;
      const next = takeLeadingToken(payload.rest);
      if (!next) return null;
      return resolveShellWord(next.token) || null;
    }
    const normalized = getNormalizedShellToken(token.token);
    if (!isShellWrapperFlagToken(normalized)) return null;
    rest = token.rest;
    if (shellWrapperFlagConsumesOperand(token.token)) {
      const operandToken = takeLeadingToken(rest);
      if (!operandToken) return null;
      rest = operandToken.rest;
    }
  }
}

const SELF_KILL_PROCESS_PATTERN =
  /(^|[^a-z0-9_-])(node(?:\.exe)?|qwen(?:-code)?(?:\.exe)?)(?=$|[^a-z0-9_-])/i;
const QWEN_PROCESS_PATTERN =
  /(^|[^a-z0-9_-])qwen(?:-code)?(?:\.exe)?(?=$|[^a-z0-9_-])/i;
const TASKKILL_IMAGE_FILTER_PATTERN = /\bimagename\s+eq\s+(.+)$/i;

const SUDO_OPTIONS_WITH_VALUES = new Set([
  '-u',
  '--user',
  '-g',
  '--group',
  '-h',
  '--host',
  '-p',
  '--prompt',
  '-C',
  '--close-from',
  '-T',
  '--command-timeout',
]);

const COMMAND_OPTIONS_WITH_VALUES = new Set<string>();

const ENV_OPTIONS_WITH_VALUES = new Set([
  '-u',
  '--unset',
  '-S',
  '--split-string',
  '-C',
  '--chdir',
]);

const KILLALL_OPTIONS_WITH_VALUES = new Set([
  '-n',
  '--ns',
  '-o',
  '--older-than',
  '-s',
  '--signal',
  '-t',
  '--tty',
  '-u',
  '--user',
  '-y',
  '--younger-than',
  '-Z',
  '--context',
]);

const PKILL_OPTIONS_WITH_VALUES = new Set([
  '-F',
  '--pidfile',
  '-G',
  '--group',
  '-g',
  '--pgroup',
  '-P',
  '--parent',
  '-s',
  '--session',
  '-t',
  '--terminal',
  '-T',
  '--thread',
  '-U',
  '--uid',
  '-u',
  '--euid',
]);

const XARGS_OPTIONS_WITH_VALUES = new Set([
  '-I',
  '-n',
  '-P',
  '-s',
  '-E',
  '-d',
  '-L',
  '-l',
  '-a',
  '-J',
  '-R',
  '--replace',
  '--max-args',
  '--max-procs',
  '--max-chars',
  '--eof',
  '--delimiter',
  '--max-lines',
  '--arg-file',
]);

export const SHELL_SELF_KILL_REJECTION =
  'Blocked: this command may terminate the running qwen-code process because it targets all node/qwen-code processes. Use task_stop for managed background shells, or kill a specific PID instead.';

function parseShellSegment(segment: string): string[] | null {
  try {
    return parse(segment, (key) => '$' + key)
      .map((token) => {
        if (typeof token === 'string') {
          return token;
        }
        if (
          typeof token === 'object' &&
          token !== null &&
          'pattern' in token &&
          typeof token.pattern === 'string'
        ) {
          return token.pattern;
        }
        return null;
      })
      .filter((token): token is string => token !== null);
  } catch {
    return null;
  }
}

function normalizeExecutableName(token: string): string {
  const executable = token.split(/[\\/]/).pop() ?? token;
  return executable.toLowerCase().replace(/\.exe$/, '');
}

function isOptionToken(token: string): boolean {
  return token.startsWith('-');
}

function optionKey(token: string): string {
  return token.startsWith('--') ? token.toLowerCase() : token;
}

function optionHasInlineValue(token: string): boolean {
  return token.includes('=') || token.includes(':');
}

function shortOptionBundleHasFlag(token: string, flag: string): boolean {
  return (
    token.startsWith('-') &&
    !token.startsWith('--') &&
    token.length > 2 &&
    token.slice(1).toLowerCase().includes(flag.toLowerCase().slice(1))
  );
}

function matchesSelfProcessPattern(value: string): boolean {
  return SELF_KILL_PROCESS_PATTERN.test(value);
}

function matchesQwenProcessPattern(value: string): boolean {
  return QWEN_PROCESS_PATTERN.test(value);
}

function isBroadNodeFullPattern(value: string): boolean {
  const normalized = value
    .trim()
    .replace(/^(\^|\\b|\.\*)+/, '')
    .replace(/(\$|\\b|\.\*)+$/, '');
  const base = normalized.split(/[\\/]/).pop()?.toLowerCase();
  return (
    base === 'node' ||
    base === 'node.exe' ||
    /^node(?:\.exe)?[*?]+$/.test(base ?? '')
  );
}

function consumeOptionsWithValues(
  tokens: string[],
  startIndex: number,
  optionsWithValues: Set<string>,
): number {
  let index = startIndex;
  while (index < tokens.length) {
    const token = tokens[index]!;
    const normalized = optionKey(token);
    if (!isOptionToken(token)) {
      break;
    }

    index++;
    if (
      (optionsWithValues.has(normalized) ||
        [...optionsWithValues].some((option) =>
          shortOptionBundleHasFlag(token, option),
        )) &&
      !optionHasInlineValue(token)
    ) {
      index++;
    }
  }
  return index;
}

function unwrapExecutionPrefixes(tokens: string[]): string[] {
  let index = 0;
  while (index < tokens.length && ENV_ASSIGNMENT_REGEX.test(tokens[index]!)) {
    index++;
  }

  while (index < tokens.length) {
    const root = normalizeExecutableName(tokens[index]!);
    if (root === 'sudo') {
      index = consumeOptionsWithValues(
        tokens,
        index + 1,
        SUDO_OPTIONS_WITH_VALUES,
      );
      continue;
    }

    if (root === 'command') {
      index = consumeOptionsWithValues(
        tokens,
        index + 1,
        COMMAND_OPTIONS_WITH_VALUES,
      );
      continue;
    }

    if (root === 'env') {
      index = consumeOptionsWithValues(
        tokens,
        index + 1,
        ENV_OPTIONS_WITH_VALUES,
      );
      while (
        index < tokens.length &&
        ENV_ASSIGNMENT_REGEX.test(tokens[index]!)
      ) {
        index++;
      }
      continue;
    }

    break;
  }

  return tokens.slice(index);
}

function getCommandSegments(command: string, depth = 0): string[] {
  const segments: string[] = [];
  for (const segment of splitCommands(command)) {
    const stripped = stripShellWrapper(segment);
    if (stripped !== segment && depth < 3) {
      segments.push(...getCommandSegments(stripped, depth + 1));
    } else if (stripped !== segment) {
      segments.push(stripped);
    } else {
      segments.push(segment);
    }
  }
  return segments;
}

function commandArguments(tokens: string[], optionsWithValues: Set<string>) {
  const args: string[] = [];
  for (let index = 1; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === '--') {
      args.push(...tokens.slice(index + 1));
      break;
    }

    const normalized = optionKey(token);
    if (isOptionToken(token)) {
      if (optionsWithValues.has(normalized) && !optionHasInlineValue(token)) {
        index++;
      }
      continue;
    }

    args.push(token);
  }
  return args;
}

function taskkillTargetsSelf(tokens: string[]): boolean {
  for (let index = 1; index < tokens.length; index++) {
    const token = tokens[index]!;
    const normalized = token.toLowerCase();

    if (normalized === '/im' || normalized === '-im') {
      const imageName = tokens[index + 1];
      if (imageName && matchesSelfProcessPattern(imageName)) {
        return true;
      }
      index++;
      continue;
    }

    if (normalized.startsWith('/im:') || normalized.startsWith('-im:')) {
      if (matchesSelfProcessPattern(token.slice(4))) {
        return true;
      }
      continue;
    }

    if (normalized === '/fi' || normalized === '-fi') {
      const filter = tokens[index + 1];
      const imageName = filter?.match(TASKKILL_IMAGE_FILTER_PATTERN)?.[1];
      if (imageName && matchesSelfProcessPattern(imageName)) {
        return true;
      }
      index++;
      continue;
    }

    if (normalized.startsWith('/fi:') || normalized.startsWith('-fi:')) {
      const imageName = token
        .slice(4)
        .match(TASKKILL_IMAGE_FILTER_PATTERN)?.[1];
      if (imageName && matchesSelfProcessPattern(imageName)) {
        return true;
      }
    }
  }

  return false;
}

function killallTargetsSelf(tokens: string[]): boolean {
  return commandArguments(tokens, KILLALL_OPTIONS_WITH_VALUES).some((arg) =>
    matchesSelfProcessPattern(arg),
  );
}

function pkillTargetsSelf(tokens: string[]): boolean {
  let usesFullCommandLine = false;
  const args: string[] = [];
  for (let index = 1; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === '--') {
      args.push(...tokens.slice(index + 1));
      break;
    }

    const normalized = optionKey(token);
    if (
      normalized === '-f' ||
      normalized === '--full' ||
      shortOptionBundleHasFlag(token, '-f')
    ) {
      usesFullCommandLine = true;
      continue;
    }

    if (isOptionToken(token)) {
      if (
        PKILL_OPTIONS_WITH_VALUES.has(normalized) &&
        !optionHasInlineValue(token)
      ) {
        index++;
      }
      continue;
    }

    args.push(token);
  }

  if (usesFullCommandLine) {
    return args.some(
      (arg) => matchesQwenProcessPattern(arg) || isBroadNodeFullPattern(arg),
    );
  }

  return args.some((arg) => matchesSelfProcessPattern(arg));
}

function pgrepTargetsSelf(tokens: string[]): boolean {
  return pkillTargetsSelf(['pkill', ...tokens.slice(1)]);
}

function pgrepSubstitutionArgs(segment: string): string[] {
  let quote: '"' | "'" | '' = '';
  let escaped = false;
  const args: string[] = [];

  for (let index = 0; index < segment.length; index++) {
    const char = segment[index]!;

    if (quote === "'") {
      if (char === "'") quote = '';
      continue;
    }

    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === '\\') {
      escaped = true;
      continue;
    }

    if (char === '"') {
      quote = quote === '"' ? '' : '"';
      continue;
    }

    if (char === "'" && quote === '') {
      quote = "'";
      continue;
    }

    if (char === '`') {
      let end = index + 1;
      let innerEscaped = false;
      for (; end < segment.length; end++) {
        const innerChar = segment[end]!;
        if (innerEscaped) {
          innerEscaped = false;
          continue;
        }
        if (innerChar === '\\') {
          innerEscaped = true;
          continue;
        }
        if (innerChar === '`') break;
      }
      if (end >= segment.length) {
        break;
      }

      const inner = segment.slice(index + 1, end).trim();
      const match = inner.match(/^pgrep\b(.*)$/i);
      if (match) {
        args.push(match[1] ?? '');
      }
      index = end;
      continue;
    }

    if (char !== '$' || segment[index + 1] !== '(') {
      continue;
    }

    const end = segment.indexOf(')', index + 2);
    if (end === -1) {
      break;
    }

    const inner = segment.slice(index + 2, end).trim();
    const match = inner.match(/^pgrep\b(.*)$/i);
    if (match) {
      args.push(match[1] ?? '');
    }
    index = end;
  }

  return args;
}

function killCommandTargetsSelf(segment: string): boolean {
  return pgrepSubstitutionArgs(segment).some((args) => {
    const parsed = parseShellSegment(`pgrep ${args}`);
    return parsed !== null && pgrepTargetsSelf(parsed);
  });
}

function xargsInvokesKill(segment: string | undefined): boolean {
  if (!segment) {
    return false;
  }
  const parsed = parseShellSegment(segment);
  if (!parsed) {
    return false;
  }
  const tokens = unwrapExecutionPrefixes(parsed);
  if (normalizeExecutableName(tokens[0] ?? '') !== 'xargs') {
    return false;
  }

  const commandTokens = unwrapExecutionPrefixes(
    commandArguments(tokens, XARGS_OPTIONS_WITH_VALUES),
  );
  const command = commandTokens.find((token) => !isOptionToken(token));
  return normalizeExecutableName(command ?? '') === 'kill';
}

export function detectSelfKillCommand(command: string): boolean {
  if (!/kill/i.test(command)) {
    return false;
  }

  // An unresolvable -c payload may be the option terminator: the word
  // after it is a script bash runs, so the self-kill gate reads it too
  // (R7-9). The base reading is still evaluated below.
  const alternate = unresolvedWrapperAlternatePayload(command);
  if (alternate !== null && detectSelfKillCommand(alternate)) {
    return true;
  }

  const segments = getCommandSegments(command);
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!;
    const parsed = parseShellSegment(segment);
    if (!parsed) {
      continue;
    }

    const tokens = unwrapExecutionPrefixes(parsed);
    if (tokens.length === 0) {
      continue;
    }

    const root = normalizeExecutableName(tokens[0]!);
    if (root === 'taskkill' && taskkillTargetsSelf(tokens)) {
      return true;
    }
    if (root === 'killall' && killallTargetsSelf(tokens)) {
      return true;
    }
    if (root === 'pkill' && pkillTargetsSelf(tokens)) {
      return true;
    }
    if (root === 'kill' && killCommandTargetsSelf(segment)) {
      return true;
    }
    if (root === 'pgrep' && pgrepTargetsSelf(tokens)) {
      for (let j = index + 1; j < segments.length; j++) {
        if (xargsInvokesKill(segments[j])) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Strip a single bare trailing `&` (bash background operator) from a
 * command string. Returns the input unchanged if the trailing form is
 * `&&` (logical AND), `\&` (escaped literal `&`), or there is no `&`
 * at the end at all.
 */
export function stripTrailingBackgroundAmp(command: string): string {
  const trimmed = command.trimEnd();
  if (!trimmed.endsWith('&')) return command;
  if (trimmed.endsWith('&&')) return command;
  if (trimmed.endsWith('\\&')) return command;
  return trimmed.slice(0, -1).trimEnd();
}

export function hasNonFinalTopLevelBackgroundOperator(
  command: string,
): boolean {
  let quote: '"' | "'" | '' = '';
  let escaped = false;
  let inBackticks = false;
  let commandSubstitutionDepth = 0;

  const previousNonWhitespace = (index: number): string | undefined => {
    for (let i = index - 1; i >= 0; i--) {
      const char = command[i];
      if (char !== undefined && !/\s/.test(char)) return char;
    }
    return undefined;
  };

  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;

    if (quote === "'") {
      if (char === "'") quote = '';
      continue;
    }

    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        quote = '';
      }
      continue;
    }

    if (inBackticks) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '`') {
        inBackticks = false;
      }
      continue;
    }

    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === '\\') {
      escaped = true;
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if (char === '`') {
      inBackticks = true;
      continue;
    }

    if (
      (char === '$' || char === '<' || char === '>') &&
      command[i + 1] === '('
    ) {
      commandSubstitutionDepth++;
      i++;
      continue;
    }

    if (char === ')' && commandSubstitutionDepth > 0) {
      commandSubstitutionDepth--;
      continue;
    }

    if (char !== '&' || commandSubstitutionDepth > 0) {
      continue;
    }

    const next = command[i + 1];
    const previous = previousNonWhitespace(i);
    if (
      next === '&' ||
      next === '>' ||
      previous === '&' ||
      previous === '>' ||
      previous === '<' ||
      previous === '|'
    ) {
      continue;
    }

    return command.slice(i + 1).trim().length > 0;
  }

  return false;
}

interface ParsedMonitorShellWrapper {
  wrapperTokens?: string[];
  innerCommand: string;
  innerQuote: '"' | "'" | '';
  innerArgsSuffix?: string;
  /** The `-c` terminator token itself expands into the script word. */
  payloadInTerminator?: boolean;
}

export interface NormalizedMonitorCommand {
  analysisCommand: string;
  safetyCommand: string;
  spawnCommand: string;
  strippedTrailingAmp: boolean;
}

function takeLeadingToken(
  input: string,
): { token: string; rest: string } | null {
  const trimmed = input.trimStart();
  if (!trimmed) {
    return null;
  }

  let quote: '"' | "'" | '' = '';
  let escaped = false;
  let inBackticks = false;
  let commandSubstitutionDepth = 0;
  let idx = 0;

  while (idx < trimmed.length) {
    const char = trimmed[idx];
    if (!char) {
      break;
    }

    if (quote === "'") {
      if (char === "'") {
        quote = '';
      }
      idx++;
      continue;
    }

    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        quote = '';
      }
      idx++;
      continue;
    }

    if (inBackticks) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '`') {
        inBackticks = false;
      }
      idx++;
      continue;
    }

    if (escaped) {
      escaped = false;
      idx++;
      continue;
    }

    if (char === '\\') {
      escaped = true;
      idx++;
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      idx++;
      continue;
    }

    if (char === '`') {
      inBackticks = true;
      idx++;
      continue;
    }

    if (
      (char === '$' || char === '<' || char === '>') &&
      trimmed[idx + 1] === '('
    ) {
      commandSubstitutionDepth++;
      idx += 2;
      continue;
    }

    if ((char === '(' || char === ')') && commandSubstitutionDepth === 0) {
      // Bare grouping operators delimit words. Keep substitutions whole, but
      // let consumers inspect a wrapper inside `( bash -c '...' )`.
      if (idx === 0) idx++;
      break;
    }

    if (char === '(') {
      commandSubstitutionDepth++;
      idx++;
      continue;
    }

    if (char === ')' && commandSubstitutionDepth > 0) {
      commandSubstitutionDepth--;
      idx++;
      continue;
    }

    if (/\s/.test(char) && commandSubstitutionDepth === 0) {
      break;
    }

    idx++;
  }

  if (
    idx === 0 ||
    quote ||
    escaped ||
    inBackticks ||
    commandSubstitutionDepth
  ) {
    return null;
  }

  return {
    token: trimmed.slice(0, idx),
    rest: trimmed.slice(idx),
  };
}

function stripSymmetricQuotes(command: string): {
  value: string;
  quote: '"' | "'" | '';
} {
  const trimmed = command.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return {
      value: trimmed.substring(1, trimmed.length - 1),
      quote: trimmed[0] as '"' | "'",
    };
  }

  return { value: trimmed, quote: '' };
}

function getNormalizedShellToken(token: string): string {
  return stripSymmetricQuotes(token).value.replace(/\\/g, '/').toLowerCase();
}

function isEnvAssignmentToken(token: string): boolean {
  return ENV_ASSIGNMENT_REGEX.test(stripSymmetricQuotes(token).value);
}

function getShellWrapperBase(token: string): string | undefined {
  return getNormalizedShellToken(token).split('/').pop();
}

function isKnownMonitorWrapperToken(token: string): boolean {
  const base = getShellWrapperBase(token);
  return (
    base === 'sh' ||
    base === 'sh.exe' ||
    base === 'bash' ||
    base === 'bash.exe' ||
    base === 'zsh' ||
    base === 'zsh.exe' ||
    base === 'cmd' ||
    base === 'cmd.exe' ||
    base === 'powershell' ||
    base === 'powershell.exe' ||
    base === 'pwsh' ||
    base === 'pwsh.exe'
  );
}

function isShellWrapperFlagToken(normalizedToken: string): boolean {
  return (
    normalizedToken.startsWith('-') ||
    normalizedToken.startsWith('/') ||
    /^\+[a-z]+$/i.test(normalizedToken)
  );
}

function shellWrapperFlagConsumesOperand(token: string): boolean {
  const normalized = getNormalizedShellToken(token);
  if (optionHasInlineValue(token)) {
    return false;
  }
  return (
    normalized === '-o' ||
    normalized === '+o' ||
    normalized === '-executionpolicy' ||
    normalized === '-file' ||
    normalized === '-encodedcommand'
  );
}

function shellWrapperCommandConsumesRest(wrapperToken: string): boolean {
  const base = getShellWrapperBase(wrapperToken);
  // POSIX shells pass exactly one argument after -c as the command string.
  // cmd.exe and PowerShell treat the remaining tokens after /c or -Command as
  // the command, so unquoted inner commands need the full rest of the line.
  return (
    base === 'cmd' ||
    base === 'cmd.exe' ||
    base === 'powershell' ||
    base === 'powershell.exe' ||
    base === 'pwsh' ||
    base === 'pwsh.exe'
  );
}

function isMonitorCommandMarker(wrapperToken: string, token: string): boolean {
  const base = getShellWrapperBase(wrapperToken);
  const normalized = getNormalizedShellToken(token);

  if (base === 'cmd' || base === 'cmd.exe') {
    return normalized === '/c';
  }

  if (
    base === 'powershell' ||
    base === 'powershell.exe' ||
    base === 'pwsh' ||
    base === 'pwsh.exe'
  ) {
    return normalized === '-command' || normalized === '-c';
  }

  return normalized === '-c' || /^-[a-z]*c[a-z]*$/i.test(normalized);
}

function parseMonitorShellWrapper(command: string): ParsedMonitorShellWrapper {
  const trimmed = command.trim();
  let rest = trimmed;
  const leadingEnvTokens: string[] = [];

  while (true) {
    const token = takeLeadingToken(rest);
    if (!token || !isEnvAssignmentToken(token.token)) {
      break;
    }
    leadingEnvTokens.push(token.token);
    rest = token.rest;
  }

  const wrapperToken = takeLeadingToken(rest);
  if (!wrapperToken || !isKnownMonitorWrapperToken(wrapperToken.token)) {
    return {
      innerCommand: trimmed,
      innerQuote: '',
    };
  }

  rest = wrapperToken.rest;
  const wrapperTokens = [...leadingEnvTokens, wrapperToken.token];

  while (true) {
    const token = takeLeadingToken(rest);
    if (!token) {
      return {
        innerCommand: trimmed,
        innerQuote: '',
      };
    }

    if (isMonitorCommandMarker(wrapperToken.token, token.token)) {
      wrapperTokens.push(token.token);
      // Same option-terminator reading as stripShellWrapper: every decoded
      // spelling of `--` hands `-c` the NEXT word, except for cmd/PowerShell
      // which have no option parser.
      let markerRest = token.rest;
      let payloadInTerminator = false;
      const afterTerminator = shellWrapperCommandConsumesRest(
        wrapperToken.token,
      )
        ? null
        : restAfterOptionTerminator(markerRest);
      if (afterTerminator !== null) {
        const terminatorToken = takeLeadingToken(markerRest)!.token;
        wrapperTokens.push(terminatorToken);
        payloadInTerminator = braceAlternatives(terminatorToken) !== null;
        markerRest = afterTerminator;
      }
      const commandToken = takeLeadingToken(markerRest);
      if (!commandToken) {
        return {
          innerCommand: trimmed,
          innerQuote: '',
        };
      }
      const { value: innerCommand, quote: innerQuote } = stripSymmetricQuotes(
        commandToken.token,
      );
      return {
        wrapperTokens,
        innerCommand,
        innerQuote,
        // Blanks only: a newline right after the script separates the
        // next command, which the script's positional words are not.
        innerArgsSuffix: commandToken.rest.replace(/^[ \t]+/, ''),
        payloadInTerminator,
      };
    }

    const normalized = getNormalizedShellToken(token.token);
    if (!isShellWrapperFlagToken(normalized)) {
      return {
        innerCommand: trimmed,
        innerQuote: '',
      };
    }

    wrapperTokens.push(token.token);
    rest = token.rest;
    if (shellWrapperFlagConsumesOperand(token.token)) {
      const operandToken = takeLeadingToken(rest);
      if (!operandToken) {
        return {
          innerCommand: trimmed,
          innerQuote: '',
        };
      }
      wrapperTokens.push(operandToken.token);
      rest = operandToken.rest;
    }
  }
}

export function normalizeMonitorCommand(
  command: string,
): NormalizedMonitorCommand {
  const {
    wrapperTokens,
    innerCommand,
    innerQuote,
    innerArgsSuffix,
    payloadInTerminator,
  } = parseMonitorShellWrapper(command);
  const leadingEnvTokens =
    wrapperTokens?.filter((token) => isEnvAssignmentToken(token)) ?? [];
  const analysisCommand = stripTrailingBackgroundAmp(innerCommand);
  const rawInnerArgsSuffix = innerArgsSuffix?.trim() ?? '';
  const normalizedInnerArgsSuffix =
    stripTrailingBackgroundAmp(rawInnerArgsSuffix);
  // Permission safety focuses on command text that the shell may expand or
  // execute: leading env assignments, the -c script, and argv suffixes. Wrapper
  // flags for modeled wrappers are preserved in spawnCommand without becoming
  // Bash(...) command-rule surface. Unmodeled execution options must stay in
  // the safety surface so normalization cannot hide their execution semantics.
  // An unresolvable payload keeps the WHOLE wrapper as the safety surface:
  // appending the following word surfaces the script bash may run, so a
  // `Bash(bash -c *)` wildcard no longer covers the unreadable spelling
  // while its readable twin asks (R7-9).
  const alternatePayload = wrapperTokens
    ? unresolvedWrapperAlternatePayload(command)
    : null;
  const removedInner = wrapperTokens
    ? shellWordQuoteRemoval(innerCommand)
    : null;
  const payloadUnresolved =
    removedInner !== null && removedInner.hasExpansion && !innerQuote;
  const safetyParts = [
    ...(wrapperTokens ? leadingEnvTokens : []),
    analysisCommand,
    ...(normalizedInnerArgsSuffix ? [normalizedInnerArgsSuffix] : []),
  ];
  const safetyCommand =
    wrapperTokens && !payloadUnresolved && safetyParts.length > 0
      ? safetyParts.join(' ').trim()
      : payloadUnresolved
        ? [safetyParts.join(' ').trim(), alternatePayload ?? '']
            .filter(Boolean)
            .join(' ')
        : analysisCommand;
  const strippedTrailingAmp =
    analysisCommand !== innerCommand ||
    normalizedInnerArgsSuffix !== rawInnerArgsSuffix;
  const spawnCommand = wrapperTokens
    ? [
        wrapperTokens.join(' '),
        payloadInTerminator
          ? ''
          : innerQuote
            ? `${innerQuote}${analysisCommand}${innerQuote}`
            : analysisCommand,
        normalizedInnerArgsSuffix,
      ]
        .filter(Boolean)
        .join(' ')
    : analysisCommand;
  const unprefixedWrapper = wrapperTokens
    ? stripShellCommandPrefixes(command)
    : undefined;
  const preserveWrapperForSafety =
    wrapperTokens &&
    (unprefixedWrapper === undefined ||
      hasUnmodeledShellCommandString(unprefixedWrapper));

  return {
    analysisCommand,
    safetyCommand: preserveWrapperForSafety ? spawnCommand : safetyCommand,
    spawnCommand,
    strippedTrailingAmp,
  };
}

export function hasNonPlainMonitorWrapper({
  safetyCommand,
  spawnCommand,
}: NormalizedMonitorCommand): boolean {
  return (
    spawnCommand !== safetyCommand &&
    unwrapPlainShell(spawnCommand) === spawnCommand
  );
}

export function hasUnsafeMonitorBackgroundOperator(command: string): boolean {
  const { innerCommand, innerArgsSuffix } = parseMonitorShellWrapper(command);
  return (
    hasNonFinalTopLevelBackgroundOperator(innerCommand) ||
    hasNonFinalTopLevelBackgroundOperator(innerArgsSuffix ?? '')
  );
}

/**
 * Whether `command` runs nothing but comments: every line blank or a `#`
 * comment, or a shell wrapper whose script does (checked the same way, so
 * nested wrappers too) with nothing after that script. Anything after the
 * script (`bash -c '# x' && echo hi`) may run, so it counts as a command;
 * plain words there are the script's positional parameters. Explicit no-ops
 * such as `true` and `:` are commands. Best-effort: a wrapper behind a
 * prefix (`nohup bash -c '# x'`) is not looked into.
 */
export function runsOnlyComments(command: string): boolean {
  const { wrapperTokens, innerCommand, innerArgsSuffix } =
    parseMonitorShellWrapper(command);
  if (wrapperTokens) {
    const suffix = innerArgsSuffix ?? '';
    // A newline right after the script starts the next command: both must
    // run only comments.
    if (/^\r?\n/.test(suffix)) {
      return (
        runsOnlyComments(innerCommand) &&
        runsOnlyComments(suffix.replace(/^\r?\n/, ''))
      );
    }
    // Words after the script are its positional parameters, which run
    // nothing; an operator there (`&& echo hi`, `; …`) runs more.
    return !/[;&|()\n`]|\$\(/.test(suffix) && runsOnlyComments(innerCommand);
  }
  return command.split('\n').every((line) => /^\s*(#|$)/.test(line));
}

/**
 * Whether a command backgrounds any part of itself with `&`: anywhere at its
 * top level, at its end, or inside a script it hands to a shell wrapper —
 * also a wrapper behind a prefix `normalizeMonitorCommand` does not unwrap
 * (`nohup bash -c './probe.sh &'`, `sudo -u ci bash -c …`, `env FOO=1 bash
 * -c …`). Nested scripts are checked the same way. An `&` inside a quoted
 * argument that is not a shell script (`gh api 'pulls?a=1&b=2'`) or escaped
 * at the end (`echo done \&`) does not count.
 *
 * The check is lexical and errs toward refusing. Each level is read twice,
 * with comments and without, and an `&` either reading finds counts: a
 * quote inside a comment cannot hide a later `&`, and neither can a `#` the
 * comment rule misreads inside `$(…)`, `$'…'` or an escaped wrapper quote.
 * So an `&` inside a comment, in a heredoc body, in `(( … ))`, or escaped
 * inside a double-quoted wrapper script is refused too.
 */
export function backgroundsAnyPart(command: string): boolean {
  return (
    backgroundsAtLevel(command, true) || backgroundsAtLevel(command, false)
  );
}

/** One reading of {@link backgroundsAnyPart} at this level; scripts it
 * hands to a wrapper are read both ways again. */
function backgroundsAtLevel(command: string, dropComments: boolean): boolean {
  const read = (text: string) =>
    dropComments ? stripShellComments(text) : text;
  const text = read(command);
  const { wrapperTokens, innerCommand, innerArgsSuffix } =
    parseMonitorShellWrapper(text);
  for (const part of [innerCommand, innerArgsSuffix ?? '']) {
    const code = read(part);
    if (
      hasNonFinalTopLevelBackgroundOperator(code) ||
      endsWithBackgroundAmp(code)
    ) {
      return true;
    }
  }
  if (wrapperTokens) return backgroundsAnyPart(innerCommand);
  // Not a wrapper at the head: look for one further along. Each recursion
  // only enters a wrapper's script, which is shorter than the command.
  let rest = takeLeadingToken(text)?.rest ?? '';
  for (
    let token = takeLeadingToken(rest);
    token;
    token = takeLeadingToken(rest)
  ) {
    if (
      parseMonitorShellWrapper(rest).wrapperTokens &&
      backgroundsAnyPart(rest)
    ) {
      return true;
    }
    rest = token.rest;
  }
  return false;
}

/**
 * Whether `command` ends with an `&` that backgrounds it: not the second half
 * of `&&`, and not escaped by an odd run of backslashes (`\&` is a literal
 * ampersand; `\\&` is a literal backslash, then a backgrounding `&`).
 */
function endsWithBackgroundAmp(command: string): boolean {
  const text = command.trimEnd();
  if (!text.endsWith('&') || text.endsWith('&&')) return false;
  let backslashes = 0;
  for (let at = text.length - 2; at >= 0 && text[at] === '\\'; at--) {
    backslashes++;
  }
  return backslashes % 2 === 0;
}

/**
 * `command` without its comments: a `#` that starts a word outside quotes
 * runs to the end of its line. Quotes and backslash escapes are tracked, so
 * `'#'`, `"a # b"`, `a\#b`, `$#` and `${#v}` stay.
 */
function stripShellComments(command: string): string {
  let out = '';
  let quote: "'" | '"' | '' = '';
  for (let at = 0; at < command.length; at++) {
    const char = command[at]!;
    if (quote === "'") {
      out += char;
      if (char === "'") quote = '';
      continue;
    }
    if (char === '\\') {
      out += char + (command[at + 1] ?? '');
      at++;
      continue;
    }
    if (quote === '"') {
      out += char;
      if (char === '"') quote = '';
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      out += char;
      continue;
    }
    if (char === '#' && (at === 0 || /[\s;&|()<>]/.test(command[at - 1]!))) {
      const end = command.indexOf('\n', at);
      if (end < 0) break;
      at = end - 1;
      continue;
    }
    out += char;
  }
  return out;
}

/**
 * Detects command substitution patterns in a shell command, following bash quoting rules:
 * - Single quotes ('): Everything literal, no substitution possible
 * - Double quotes ("): Command substitution with $() and backticks unless escaped with \
 * - No quotes: Command substitution with $(), <(), and backticks
 *
 * This function also understands heredocs:
 * - If a heredoc delimiter is quoted (e.g. `<<'EOF'`), bash will not perform
 *   expansions in the heredoc body, so substitution-like text is allowed.
 * - If a heredoc delimiter is unquoted (e.g. `<<EOF`), bash will perform
 *   expansions in the heredoc body, so command substitution is blocked there too.
 * @param command The shell command string to check
 * @returns true if command substitution would be executed by bash
 */
export function detectCommandSubstitution(command: string): boolean {
  type PendingHeredoc = {
    delimiter: string;
    isQuotedDelimiter: boolean;
    stripLeadingTabs: boolean;
  };

  const isWordBoundary = (char: string): boolean => {
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      return true;
    }
    // Shell metacharacters that would terminate a WORD token in this context.
    // This helps correctly parse heredoc delimiters in cases like `<<EOF;`.
    return [';', '&', '|', '<', '>', '(', ')'].includes(char);
  };

  const parseHeredocOperator = (
    startIndex: number,
  ): { nextIndex: number; heredoc: PendingHeredoc } | null => {
    // startIndex points at the first '<' of the `<<` operator.
    if (command[startIndex] !== '<' || command[startIndex + 1] !== '<') {
      return null;
    }

    let i = startIndex + 2;
    const stripLeadingTabs = command[i] === '-';
    if (stripLeadingTabs) i++;

    // Skip whitespace between operator and delimiter word.
    while (i < command.length && (command[i] === ' ' || command[i] === '\t')) {
      i++;
    }

    // Parse the delimiter WORD token. If any quoting is used in the delimiter,
    // bash disables expansions in the heredoc body.
    let delimiter = '';
    let isQuotedDelimiter = false;
    let inSingleQuotes = false;
    let inDoubleQuotes = false;

    while (i < command.length) {
      const char = command[i]!;
      if (!inSingleQuotes && !inDoubleQuotes && isWordBoundary(char)) {
        break;
      }

      if (!inSingleQuotes && !inDoubleQuotes) {
        if (char === "'") {
          isQuotedDelimiter = true;
          inSingleQuotes = true;
          i++;
          continue;
        }
        if (char === '"') {
          isQuotedDelimiter = true;
          inDoubleQuotes = true;
          i++;
          continue;
        }
        if (char === '\\') {
          isQuotedDelimiter = true;
          i++;
          if (i >= command.length) break;
          delimiter += command[i]!;
          i++;
          continue;
        }
        delimiter += char;
        i++;
        continue;
      }

      if (inSingleQuotes) {
        if (char === "'") {
          inSingleQuotes = false;
          i++;
          continue;
        }
        delimiter += char;
        i++;
        continue;
      }

      // inDoubleQuotes
      if (char === '"') {
        inDoubleQuotes = false;
        i++;
        continue;
      }
      if (char === '\\') {
        // Backslash quoting is supported in double-quoted words. For our
        // purposes, treat it as quoting and include the escaped char as-is.
        isQuotedDelimiter = true;
        i++;
        if (i >= command.length) break;
        delimiter += command[i]!;
        i++;
        continue;
      }
      delimiter += char;
      i++;
    }

    // If we couldn't parse a delimiter WORD, this isn't a supported heredoc
    // operator for our purposes (e.g. a here-string like `<<<`).
    if (delimiter.length === 0) {
      return null;
    }

    return {
      nextIndex: i,
      heredoc: {
        delimiter,
        isQuotedDelimiter,
        stripLeadingTabs,
      },
    };
  };

  const lineHasCommandSubstitution = (line: string): boolean => {
    for (let i = 0; i < line.length; i++) {
      const char = line[i]!;
      const nextChar = line[i + 1];

      // In unquoted heredocs, backslash can be used to escape `$` and backticks.
      if (char === '\\') {
        i++; // Skip the escaped char (if any)
        continue;
      }

      if (char === '$' && nextChar === '(') {
        return true;
      }

      if (char === '`') {
        return true;
      }
    }
    return false;
  };

  const consumeHeredocBodies = (
    startIndex: number,
    pending: PendingHeredoc[],
  ): { nextIndex: number; hasSubstitution: boolean } => {
    let i = startIndex;

    for (const heredoc of pending) {
      // Track `$\<newline>` line continuations in unquoted heredocs, since
      // bash ignores `\<newline>` during heredoc expansions and this can join
      // `$` and `(` across lines to form `$(`.
      let pendingDollarLineContinuation = false;

      while (i <= command.length) {
        const lineStart = i;
        while (
          i < command.length &&
          command[i] !== '\n' &&
          command[i] !== '\r'
        ) {
          i++;
        }
        const lineEnd = i;

        let newlineLength = 0;
        if (
          i < command.length &&
          command[i] === '\r' &&
          command[i + 1] === '\n'
        ) {
          newlineLength = 2;
        } else if (
          i < command.length &&
          (command[i] === '\n' || command[i] === '\r')
        ) {
          newlineLength = 1;
        }

        const rawLine = command.slice(lineStart, lineEnd);
        const effectiveLine = heredoc.stripLeadingTabs
          ? rawLine.replace(/^\t+/, '')
          : rawLine;

        if (effectiveLine === heredoc.delimiter) {
          i = lineEnd + newlineLength;
          break;
        }

        if (!heredoc.isQuotedDelimiter) {
          if (pendingDollarLineContinuation && effectiveLine.startsWith('(')) {
            return { nextIndex: i, hasSubstitution: true };
          }

          if (lineHasCommandSubstitution(effectiveLine)) {
            return { nextIndex: i, hasSubstitution: true };
          }

          pendingDollarLineContinuation = false;
          if (
            newlineLength > 0 &&
            rawLine.length >= 2 &&
            rawLine.endsWith('\\') &&
            rawLine[rawLine.length - 2] === '$'
          ) {
            let backslashCount = 0;
            for (
              let j = rawLine.length - 3;
              j >= 0 && rawLine[j] === '\\';
              j--
            ) {
              backslashCount++;
            }
            const isEscapedDollar = backslashCount % 2 === 1;
            pendingDollarLineContinuation = !isEscapedDollar;
          }
        }

        // Advance to the next line (or end).
        i = lineEnd + newlineLength;
        if (newlineLength === 0) {
          break;
        }
      }
    }

    return { nextIndex: i, hasSubstitution: false };
  };

  let inSingleQuotes = false;
  let inDoubleQuotes = false;
  let inBackticks = false;
  const comments = new ShellCommentContext();
  const pendingHeredocs: PendingHeredoc[] = [];
  let i = 0;

  while (i < command.length) {
    const char = command[i]!;
    const nextChar = command[i + 1];

    // If we just finished parsing a heredoc operator, the heredoc body begins
    // after the command line ends (a newline). Once we hit that newline,
    // consume heredoc bodies sequentially before continuing.
    if (!inSingleQuotes && !inDoubleQuotes && !inBackticks) {
      if (char === '\r' && nextChar === '\n') {
        if (pendingHeredocs.length > 0) {
          const result = consumeHeredocBodies(i + 2, pendingHeredocs);
          if (result.hasSubstitution) return true;
          pendingHeredocs.length = 0;
          i = result.nextIndex;
          continue;
        }
      } else if (char === '\n' || char === '\r') {
        if (pendingHeredocs.length > 0) {
          const result = consumeHeredocBodies(i + 1, pendingHeredocs);
          if (result.hasSubstitution) return true;
          pendingHeredocs.length = 0;
          i = result.nextIndex;
          continue;
        }
      }
    }

    const comment = comments.read(command, i, inSingleQuotes, inDoubleQuotes);
    if (comment) {
      i = comment.end;
      continue;
    }

    // Handle escaping - only works outside single quotes
    if (char === '\\' && !inSingleQuotes) {
      if (nextChar === '\n' && command[i - 1] === '$') {
        let dollarStart = i - 1;
        while (dollarStart > 0 && command[dollarStart - 1] === '$') {
          dollarStart--;
        }
        let escapeStart = dollarStart;
        while (escapeStart > 0 && command[escapeStart - 1] === '\\') {
          escapeStart--;
        }
        if (
          (i - dollarStart) % 2 === 1 &&
          (dollarStart - escapeStart) % 2 === 0 &&
          command[i + 2] === '('
        ) {
          return true;
        }
      }
      i += 2; // Skip the escaped character
      continue;
    }

    // Handle quote state changes
    if (char === "'" && !inDoubleQuotes && !inBackticks) {
      inSingleQuotes = !inSingleQuotes;
    } else if (char === '"' && !inSingleQuotes && !inBackticks) {
      inDoubleQuotes = !inDoubleQuotes;
    } else if (char === '`' && !inSingleQuotes) {
      // Backticks work outside single quotes (including in double quotes)
      inBackticks = !inBackticks;
    }

    // Detect heredoc operators (`<<` / `<<-`) only in command-line context.
    if (
      !inSingleQuotes &&
      !inDoubleQuotes &&
      !inBackticks &&
      char === '<' &&
      nextChar === '<'
    ) {
      const parsed = parseHeredocOperator(i);
      if (parsed) {
        pendingHeredocs.push(parsed.heredoc);
        i = parsed.nextIndex;
        continue;
      }
    }

    // Check for command substitution patterns that would be executed.
    // Note: heredoc body content is handled separately via consumeHeredocBodies.
    if (!inSingleQuotes) {
      // $(...) command substitution - works in double quotes and unquoted
      if (char === '$' && nextChar === '(') {
        return true;
      }

      if (
        char === '$' &&
        nextChar === '{' &&
        /^\$\{[A-Za-z_][A-Za-z0-9_]*@P\}/.test(command.slice(i))
      ) {
        return true;
      }

      // <(...) process substitution - works unquoted only (not in double quotes)
      if (char === '<' && nextChar === '(' && !inDoubleQuotes && !inBackticks) {
        return true;
      }

      // >(...) process substitution - works unquoted only (not in double quotes)
      if (char === '>' && nextChar === '(' && !inDoubleQuotes && !inBackticks) {
        return true;
      }

      // Backtick command substitution.
      // We treat any unescaped backtick outside single quotes as substitution.
      if (char === '`') {
        return true;
      }
    }

    i++;
  }

  // If there are pending heredocs but no newline/body, there is nothing left to
  // scan for heredoc-body substitutions.
  return false;
}

/**
 * User-facing warning emitted when a shell-tool invocation contains
 * command substitution (`$(...)`, backticks, `<(...)`, `>(...)`, or
 * `${parameter@P}`).
 * Shared across the shell-tool and monitor-tool confirmation paths so
 * the wording can't drift between sites — see #4386 review (round 3).
 */
export const COMMAND_SUBSTITUTION_WARNING =
  'Contains command substitution ($(...), backticks, <(...), >(...), or ${parameter@P}).';

/**
 * Single dual-check predicate: does the command contain shell command
 * substitution either as written (raw) or after `stripShellWrapper`
 * unwraps it? The raw check catches substitution that lives inside
 * leading env-prefix tokens (e.g. `FOO=$(curl evil) bash -c 'echo ok'`,
 * where stripShellWrapper discards the env-prefix AND unwraps to
 * `echo ok`, leaving no trace of the substitution). The stripped
 * check catches substitution inside the wrapper's quoted body
 * (e.g. `bash -c 'echo $(cat secret)'`, where the raw `$(` sits inside
 * outer single quotes and is invisible to a raw-only check).
 *
 * Used by `buildShellExecWarnings` (UI warning surface),
 * `shouldAuditSubstitutionBypass` (audit log gate), and the
 * pre-AST gates in `ShellToolInvocation.getDefaultPermission`,
 * `MonitorToolInvocation.getDefaultPermission`, and
 * `PermissionManager.resolveDefaultPermission`. Centralising the
 * dual-check here keeps detection semantics in lockstep across all
 * surfaces (a change here propagates to every consumer). See PR #4386
 * round 6 for the env-prefix wrapper regression that motivated this.
 */
export function hasShellSubstitution(rawCommand: string): boolean {
  if (typeof rawCommand !== 'string' || rawCommand.length === 0) return false;
  if (detectCommandSubstitution(rawCommand)) return true;
  const stripped = stripShellWrapper(rawCommand);
  return stripped !== rawCommand && detectCommandSubstitution(stripped);
}

/**
 * Build the warnings array for a shell-like tool's exec confirmation.
 * Returns `undefined` when nothing to flag — callers should only assign
 * the `warnings` field when the result is truthy, mirroring the
 * existing `if (warnings.length > 0)` pattern at each call site.
 *
 * Delegates the detection logic to `hasShellSubstitution` so the
 * dual-check semantics stay in one place; the historical 2-arg
 * signature is kept for callers that already have both forms in scope.
 */
export function buildShellExecWarnings(
  strippedCommand: string,
  rawCommand: string,
): string[] | undefined {
  // Either input may carry the substitution. Use the dual-aware
  // predicate so the detection logic is identical to the audit-log path.
  if (
    hasShellSubstitution(rawCommand) ||
    detectCommandSubstitution(strippedCommand)
  ) {
    return [COMMAND_SUBSTITUTION_WARNING];
  }
  return undefined;
}

/**
 * The confirmation warning for a shell-like tool whose `directory` is outside
 * the workspace. The workspace check follows symlinks, so name the directory
 * it resolved to: a link inside the workspace that points out would otherwise
 * be shown by a path that looks internal.
 */
export function buildOutsideWorkspaceWarning(directory: string): string {
  let resolved: string;
  try {
    resolved = resolveWorkspacePath(directory);
  } catch {
    // Unresolvable: show the directory as given.
    resolved = path.resolve(directory);
  }
  return resolved === path.resolve(directory)
    ? `Runs outside the workspace in ${directory}`
    : `Runs outside the workspace in ${resolved} (via ${directory})`;
}

/**
 * Checks a shell command against security policies and permission rules.
 *
 * Uses PermissionManager (via config.getPermissionManager()) to evaluate each
 * sub-command.  The function operates in two modes:
 *
 * 1.  **"Default Deny" Mode (sessionAllowlist is provided):** Used for
 *     user-defined scripts / custom commands. A command is only permitted if
 *     it is found in the allow rules OR the provided `sessionAllowlist`.
 *     Commands not explicitly allowed are treated as a soft denial.
 *
 * 2.  **"Default Allow" Mode (sessionAllowlist is NOT provided):** Used for
 *     direct tool invocations by the model. Commands with a 'deny' decision
 *     are hard-blocked; 'ask' requires confirmation; all others are allowed.
 *
 * @param command The shell command string to validate.
 * @param config The application configuration.
 * @param sessionAllowlist A session-level list of approved commands. Its
 *   presence activates "Default Deny" mode.
 * @returns An object detailing which commands are not allowed.
 */
export async function checkCommandPermissions(
  command: string,
  config: Config,
  sessionAllowlist?: Set<string>,
): Promise<{
  allAllowed: boolean;
  disallowedCommands: string[];
  blockReason?: string;
  isHardDenial?: boolean;
}> {
  // Disallow command substitution for security.
  if (detectCommandSubstitution(command)) {
    return {
      allAllowed: false,
      disallowedCommands: [command],
      blockReason:
        'Command substitution using $(), `` ` ``, <(), >(), or ${parameter@P} is not allowed for security reasons',
      isHardDenial: true,
    };
  }

  const pm = config.getPermissionManager?.();
  const partitioned = pm?.isPartitionedDataSinkHeredoc?.(command);
  const useBashReadContext =
    pm && !partitioned && getShellConfiguration().shell === 'bash';
  const normalize = (cmd: string): string => cmd.trim().replace(/\s+/g, ' ');
  const originalParts = splitCommands(
    command,
    useBashReadContext ? trimBashSpaces : undefined,
  );
  const commandsToValidate = originalParts.map(normalize);
  const invocation: AnyToolInvocation & { params: { command: string } } = {
    params: { command: '' },
  } as AnyToolInvocation & { params: { command: string } };

  // When PermissionManager is available, use PM-based evaluation.
  if (pm) {
    // When `command` is a partitioned data-sink heredoc, `splitCommands()`
    // strips newlines before per-segment checks, bypassing `PermissionManager`'s
    // heredoc prefix-allow floor and cross-line outer deny/ask checks (R3-4).
    const checkedHeaders = new Set(
      pm.partitionedDataSinkHeaders?.(command).map(normalize),
    );
    let fullPartitionedDecision: 'allow' | 'ask' | 'default' | undefined;
    const approvedWholeCommand =
      originalParts.length > 1 && sessionAllowlist?.has(command);
    if (partitioned || approvedWholeCommand) {
      const decision = await pm.isCommandAllowed(command);
      if (decision === 'deny') {
        return {
          allAllowed: false,
          disallowedCommands: [command],
          blockReason: `Command '${command}' is blocked by permission rules`,
          isHardDenial: true,
        };
      }
      if (partitioned) fullPartitionedDecision = decision;
    }

    const disallowedCommands: string[] = [];
    const readContext: string[] = [];
    let changesDirectory = false;
    let confirmWholeCommand = false;

    for (const [index, cmd] of commandsToValidate.entries()) {
      const originalPart = originalParts[index]!;
      const contextChange =
        !partitioned && originalParts.length > 1
          ? await getShellReadContextChange(originalPart)
          : undefined;
      changesDirectory ||= contextChange === 'directory';
      const usesPreviousContext = changesDirectory && readContext.length > 0;
      // Carry the shell state without reclassifying independent steps.
      let readCommand = originalPart;
      if (usesPreviousContext) {
        // This output opens no paths. A prior directory change that
        // already passed permission checks does not need to be checked again.
        const outputAfterApprovedCd =
          useBashReadContext &&
          disallowedCommands.length === 0 &&
          (await isShellOutputWithoutPaths(originalPart)) &&
          (await isShellDirectoryContext(readContext.join('\n')));
        if (!outputAfterApprovedCd) {
          // Keep the existing pwd check for directory commands with
          // additional shell syntax, such as an input redirection.
          const preceding =
            useBashReadContext && /^pwd(?:[ \t]+-[LP]+)*$/.test(originalPart)
              ? readContext.map((part) =>
                  part.replace(
                    /^(?:command(?:[ \t]+-p)?|builtin)(?:[ \t]+--)?[ \t]+(?=cd(?:[ \t]|$))/,
                    '',
                  ),
                )
              : readContext;
          readCommand = [...preceding, originalPart].join('\n');
        }
      }
      if (contextChange) readContext.push(originalPart);

      // 1. Session allowlist always wins (checked first regardless of PM rules)
      if (sessionAllowlist) {
        invocation.params['command'] = partitioned ? cmd : originalPart;
        const isSessionAllowed = doesToolInvocationMatch(
          'run_shell_command',
          invocation,
          [...sessionAllowlist].flatMap((c) =>
            SHELL_TOOL_NAMES.map((name) => `${name}(${c})`),
          ),
        );
        if (isSessionAllowed) continue;
      }

      const decision = await pm.isCommandAllowed(
        cmd,
        undefined,
        partitioned || readCommand === cmd ? undefined : readCommand,
      );

      if (decision === 'deny') {
        return {
          allAllowed: false,
          disallowedCommands: [cmd],
          blockReason: `Command '${cmd}' is blocked by permission rules`,
          isHardDenial: true,
        };
      }

      // An isolated heredoc header has no closing delimiter. It was already
      // checked with the full body; keep independent per-piece denials.
      if (decision === 'ask' && partitioned && checkedHeaders.has(cmd))
        continue;
      if (decision === 'ask' || (decision === 'default' && sessionAllowlist)) {
        confirmWholeCommand ||= usesPreviousContext;
        disallowedCommands.push(partitioned ? cmd : originalPart);
      }
    }

    if (confirmWholeCommand) {
      if (approvedWholeCommand) {
        return { allAllowed: true, disallowedCommands: [] };
      }
      disallowedCommands.splice(0, disallowedCommands.length, command);
    }

    // After both full-command and per-segment hard-deny checks have passed,
    // an exact verbatim `sessionAllowlist` entry for the partitioned heredoc
    // lets both `ProceedOnce` and `ProceedAlways` converge in a single prompt;
    // otherwise include the full command when its verdict is not `allow`.
    if (fullPartitionedDecision !== undefined) {
      if (sessionAllowlist?.has(command)) {
        return { allAllowed: true, disallowedCommands: [] };
      }
      if (fullPartitionedDecision !== 'allow') {
        // Every per-segment entry in `disallowedCommands` is whitespace-collapsed
        // by `normalize`, whereas a partitioned heredoc always contains `\n`, so
        // `command` cannot already be present.
        disallowedCommands.push(command);
      }
    }

    if (disallowedCommands.length > 0) {
      return {
        allAllowed: false,
        disallowedCommands,
        blockReason: `Command(s) require confirmation. Disallowed commands: ${disallowedCommands.map((c) => JSON.stringify(c)).join(', ')}`,
        isHardDenial: false,
      };
    }

    return { allAllowed: true, disallowedCommands: [] };
  }

  // ── Legacy fallback (no PermissionManager) ──────────────────────────────
  // Used by SDK consumers that have not yet migrated to the permissions system,
  // or in unit tests that mock only getCoreTools/getPermissionsDeny.

  // 1. Blocklist Check (Highest Priority)
  const excludeTools = config.getPermissionsDeny() || [];
  const isWildcardBlocked = SHELL_TOOL_NAMES.some((name) =>
    excludeTools.includes(name),
  );

  if (isWildcardBlocked) {
    return {
      allAllowed: false,
      disallowedCommands: commandsToValidate,
      blockReason: 'Shell tool is globally disabled in configuration',
      isHardDenial: true,
    };
  }

  for (const cmd of commandsToValidate) {
    invocation.params['command'] = cmd;
    if (
      doesToolInvocationMatch('run_shell_command', invocation, excludeTools)
    ) {
      return {
        allAllowed: false,
        disallowedCommands: [cmd],
        blockReason: `Command '${cmd}' is blocked by configuration`,
        isHardDenial: true,
      };
    }
  }

  const coreTools = config.getCoreTools() || [];
  const isWildcardAllowed = SHELL_TOOL_NAMES.some((name) =>
    coreTools.includes(name),
  );

  // If there's a global wildcard, all commands are allowed at this point
  // because they have already passed the blocklist check.
  if (isWildcardAllowed) {
    return { allAllowed: true, disallowedCommands: [] };
  }

  const disallowedCommands: string[] = [];

  if (sessionAllowlist) {
    // "DEFAULT DENY" MODE: A session allowlist is provided.
    // All commands must be in either the session or global allowlist.
    const normalizedSessionAllowlist = new Set(
      [...sessionAllowlist].flatMap((cmd) =>
        SHELL_TOOL_NAMES.map((name) => `${name}(${cmd})`),
      ),
    );

    for (const cmd of commandsToValidate) {
      invocation.params['command'] = cmd;
      const isSessionAllowed = doesToolInvocationMatch(
        'run_shell_command',
        invocation,
        [...normalizedSessionAllowlist],
      );
      if (isSessionAllowed) continue;

      const isGloballyAllowed = doesToolInvocationMatch(
        'run_shell_command',
        invocation,
        coreTools,
      );
      if (isGloballyAllowed) continue;

      disallowedCommands.push(cmd);
    }

    if (disallowedCommands.length > 0) {
      return {
        allAllowed: false,
        disallowedCommands,
        blockReason: `Command(s) not on the global or session allowlist. Disallowed commands: ${disallowedCommands
          .map((c) => JSON.stringify(c))
          .join(', ')}`,
        isHardDenial: false, // This is a soft denial; confirmation is possible.
      };
    }
  } else {
    // "DEFAULT ALLOW" MODE: No session allowlist.
    const hasSpecificAllowedCommands =
      coreTools.filter((tool) =>
        SHELL_TOOL_NAMES.some((name) => tool.startsWith(`${name}(`)),
      ).length > 0;

    if (hasSpecificAllowedCommands) {
      for (const cmd of commandsToValidate) {
        invocation.params['command'] = cmd;
        const isGloballyAllowed = doesToolInvocationMatch(
          'run_shell_command',
          invocation,
          coreTools,
        );
        if (!isGloballyAllowed) {
          disallowedCommands.push(cmd);
        }
      }
      if (disallowedCommands.length > 0) {
        return {
          allAllowed: false,
          disallowedCommands,
          blockReason: `Command(s) not in the allowed commands list. Disallowed commands: ${disallowedCommands
            .map((c) => JSON.stringify(c))
            .join(', ')}`,
          isHardDenial: false, // This is a soft denial.
        };
      }
    }
    // If no specific global allowlist exists, and it passed the blocklist,
    // the command is allowed by default.
  }

  // If all checks for the current mode pass, the command is allowed.
  return { allAllowed: true, disallowedCommands: [] };
}

/**
 * Executes a command with the given arguments without using a shell.
 *
 * This is a wrapper around Node.js's `execFile`, which spawns a process
 * directly without invoking a shell, making it safer than `exec`.
 * It's suitable for short-running commands with limited output.
 *
 * @param command The command to execute (e.g., 'git', 'osascript').
 * @param args Array of arguments to pass to the command.
 * @param options Optional spawn options including:
 *   - preserveOutputOnError: If false (default), rejects on error.
 *                           If true, resolves with output and error code.
 *   - Other standard spawn options (e.g., cwd, env).
 * @returns A promise that resolves with stdout, stderr strings, and exit code.
 * @throws Rejects with an error if the command fails (unless preserveOutputOnError is true).
 */
export function execCommand(
  command: string,
  args: string[],
  options: { preserveOutputOnError?: boolean } & ExecFileOptions = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { encoding: 'utf8', ...options },
      (error, stdout, stderr) => {
        if (error) {
          if (!options.preserveOutputOnError) {
            reject(error);
          } else {
            resolve({
              stdout: String(stdout ?? ''),
              stderr: String(stderr ?? ''),
              code: typeof error.code === 'number' ? error.code : 1,
            });
          }
          return;
        }
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          code: 0,
        });
      },
    );
    child.on('error', reject);
  });
}

/**
 * Resolves the path of a command in the system's PATH.
 * @param {string} command The command name (e.g., 'git', 'grep').
 * @returns {path: string | null; error?: Error} The path of the command, or null if it is not found and any error that occurred.
 */
export function resolveCommandPath(command: string): {
  path: string | null;
  error?: Error;
} {
  try {
    const isWin = process.platform === 'win32';

    if (isWin) {
      const checkCommand = 'where.exe';
      const checkArgs = [command];

      let result: string | null = null;
      try {
        result = execFileSync(checkCommand, checkArgs, {
          encoding: 'utf8',
          shell: false,
        }).trim();
      } catch {
        return { path: null, error: undefined };
      }

      return result ? { path: result } : { path: null };
    } else {
      const shell = '/bin/sh';
      const checkArgs = ['-c', `command -v ${escapeShellArg(command, 'bash')}`];

      let result: string | null = null;
      try {
        result = execFileSync(shell, checkArgs, {
          encoding: 'utf8',
          shell: false,
        }).trim();
      } catch {
        return { path: null, error: undefined };
      }

      if (!result) return { path: null, error: undefined };
      accessSync(result, fsConstants.X_OK);
      return { path: result, error: undefined };
    }
  } catch (error) {
    return {
      path: null,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

/**
 * Checks if a command is available in the system's PATH.
 * @param {string} command The command name (e.g., 'git', 'grep').
 * @returns {available: boolean; error?: Error} The availability of the command and any error that occurred.
 */
export function isCommandAvailable(command: string): {
  available: boolean;
  error?: Error;
} {
  const { path, error } = resolveCommandPath(command);
  return { available: path !== null, error };
}

export async function isCommandAllowed(
  command: string,
  config: Config,
): Promise<{ allowed: boolean; reason?: string }> {
  // By not providing a sessionAllowlist, we invoke "default allow" behavior.
  const { allAllowed, blockReason } = await checkCommandPermissions(
    command,
    config,
  );
  if (allAllowed) {
    return { allowed: true };
  }
  return { allowed: false, reason: blockReason };
}

export function isCommandNeedsPermission(command: string): {
  requiresPermission: boolean;
  reason?: string;
} {
  const isAllowed = isShellCommandReadOnly(command);

  if (isAllowed) {
    return { requiresPermission: false };
  }

  return {
    requiresPermission: true,
    reason: 'Command requires permission to execute.',
  };
}

/**
 * Checks user arguments for potentially dangerous shell characters.
 * This is used to validate arguments before they are substituted into
 * shell command templates (e.g., $ARGUMENTS placeholder).
 *
 * Note: This does NOT remove outer quotes - it validates the raw input.
 * Use escapeShellArg() for safe shell argument escaping.
 *
 * @param args - The raw user arguments string
 * @returns Object with isSafe flag and list of dangerous patterns found
 */
export function checkArgumentSafety(args: string): {
  isSafe: boolean;
  dangerousPatterns: string[];
} {
  const dangerousPatterns: string[] = [];

  // Command substitution patterns
  if (args.includes('$(')) dangerousPatterns.push('$() command substitution');
  if (args.includes('`'))
    dangerousPatterns.push('backtick command substitution');
  if (args.includes('<(')) dangerousPatterns.push('<() process substitution');
  if (args.includes('>(')) dangerousPatterns.push('>() process substitution');

  // Command separators (outside of quotes)
  if (args.includes(';')) dangerousPatterns.push('; command separator');
  if (args.includes('|')) dangerousPatterns.push('| pipe');
  if (args.includes('&&')) dangerousPatterns.push('&& AND operator');
  if (args.includes('||')) dangerousPatterns.push('|| OR operator');

  // Background execution (space + &, with optional surrounding)
  if (args.includes(' &') || args.includes('& '))
    dangerousPatterns.push('& background operator');

  // Input/Output redirection
  if (args.includes('>') || args.includes('<')) {
    if (/>\s|\d>/.test(args)) dangerousPatterns.push('> output redirection');
    if (/<\s|\d</.test(args)) dangerousPatterns.push('< input redirection');
  }

  return {
    isSafe: dangerousPatterns.length === 0,
    dangerousPatterns,
  };
}

// ConPTY on Windows builds <= 19041 has known reliability issues (missing
// output, hangs). VS Code uses the same cutoff: microsoft/vscode#123725.
const CONPTY_MIN_WINDOWS_BUILD = 19042;

export function shouldDefaultToNodePty(): boolean {
  if (os.platform() !== 'win32') return true;
  const build = parseInt(os.release().split('.')[2] ?? '', 10);
  return !isNaN(build) && build >= CONPTY_MIN_WINDOWS_BUILD;
}
