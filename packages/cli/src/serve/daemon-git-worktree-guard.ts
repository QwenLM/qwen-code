/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'shell-quote';
import {
  getShellConfiguration,
  hasByteValuedAnsiCEscape,
  splitCommands,
} from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { isWithinRoot } from '@qwen-code/qwen-code-core/utils/fileUtils.js';
import { realpathNearestExistingAsync } from '@qwen-code/qwen-code-core/utils/paths.js';
import type { ShellType } from '@qwen-code/qwen-code-core';
import {
  decodeAnsiCBytes,
  decodeAnsiCEscape,
  findLiteralArithmeticExpansionEnd,
  isLiteralShellArithmetic,
} from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import {
  EXTERNAL_TOOL_GUARD_MAX_DENIAL_REASON_CHARS,
  SHELL_EXECUTING_TOOL_NAMES as SHELL_EXECUTING_TOOLS,
} from '@qwen-code/acp-bridge/externalToolGuard';
import type {
  ExternalToolGuardHandler,
  ExternalToolGuardPrepareRequest,
  ExternalToolGuardPrepareResult,
} from '@qwen-code/acp-bridge/bridgeOptions';
import { readSshWorkspace } from '@qwen-code/serve/support/serve/ssh-workspace-store.js';

// Git subcommands allowed even when relocated outside the session working
// directory. Limited to subcommands verified to neither write files nor
// execute programs configured by the target repository on the managed
// (non-tty) output path. `diff`/`log`/`show`/`blame` are excluded: `--output`
// writes files and textconv drivers run commands from target-repository
// config. `grep` takes the same `--textconv` path; `status` and `ls-files`
// both run the target repository's core.fsmonitor (measured on git 2.47.3 —
// `ls-files` executes the hook even though it writes no index); and
// `describe --dirty`/`--broken` rewrite the target index whenever its stat
// cache is stale (a plain `describe` does not, but the flag is one token
// away), so none of them is read-only here.
const RELOCATED_READ_ONLY_GIT_SUBCOMMANDS = new Set(['cat-file', 'rev-parse']);

// Flags that break the invariant above wherever they appear: `--output`
// writes a file, and `--textconv`/`--filters` run the *target* repository's
// configured drivers (`git -C <outside> cat-file --textconv --path=f HEAD:f`
// executes its `diff.<driver>.textconv` command). A subcommand from the set
// above carrying one of these is treated as any other relocated command.
const RELOCATED_READ_ONLY_DISQUALIFYING_FLAGS = new Set([
  '--filters',
  '--output',
  '--textconv',
]);

// Git global options whose next argv entry is consumed as a value.
// `--exec-path` and `--list-cmds` are deliberately absent: real git only
// accepts their `=<value>` form (a bare `--exec-path` prints and exits), so
// modelling them as value-taking would swallow the token that follows them.
// An unmodelled value-taking option is not merely ignored: its value is read
// as the subcommand, which ends option parsing and hides every relocation
// after it (`git --shallow-file <p> -C <outside> reset --hard`).
const GIT_GLOBAL_OPTIONS_WITH_VALUES = new Set([
  '--attr-source',
  '--namespace',
  '--shallow-file',
  '--super-prefix',
]);

// `-c`/`--config-env` keys whose values git executes through a shell. A
// relocated mutation can be embedded in such a value with no relocation in
// the outer argv, so these mark a mutating invocation unresolved. Git config
// keys are case-insensitive, so these are matched against a lowercased key.
const GIT_COMMAND_CONFIG_KEY_PATTERNS = [
  /^alias\./,
  /^core\.(askpass|editor|fsmonitor|pager|sshcommand)$/,
  /^credential\.helper$/,
  /^diff\..+\.(command|textconv)$/,
  /^difftool\./,
  /^filter\./,
  /^core\.hookspath$/,
  /^gpg\.(.+\.)?program$/,
  /^merge\..+\.driver$/,
  /^mergetool\./,
  /^pager\./,
  /^sequence\.editor$/,
  /^uploadpack\.packobjectshook$/,
  /^browser\..+\.cmd$/,
  /^core\.gitproxy$/,
  /^credential\..+\.helper$/,
  /^diff\.external$/,
  /^gc\.recentobjectshook$/,
  /^help\.browser$/,
  /^interactive\.difffilter$/,
  /^remote\..+\.(proxy|receivepack|uploadpack)$/,
  /^ssh\.variant$/,
  /^tar\..+\.command$/,
  /^trailer\..+\.command$/,
  /^man\..+\.cmd$/,
  /^sendemail\.(sendmailcmd|tocmd|cccmd)$/,
  /^web\.browser$/,
  // Pulls in a config file the guard cannot read: it can carry a
  // `core.worktree` redirect or any command-executing key, so it is
  // undecidable and fails closed.
  /^include\.path$/,
  /^includeif\..+\.path$/,
  /^imap\.tunnel$/,
  /^instaweb\.httpd$/,
];

// Environment assignments that redirect git's repository selection (mirrors
// core shell.ts GIT_ENV_SHIFTS_REPO).
const GIT_DIR_ENV_KEYS = new Set(['GIT_COMMON_DIR', 'GIT_DIR']);
const GIT_WORK_TREE_ENV_KEYS = new Set(['GIT_INDEX_FILE', 'GIT_WORK_TREE']);
// Keys that redirect where git writes or which config it reads without
// naming a repository the containment check can resolve. Measured on git
// 2.47.3: `GIT_OBJECT_DIRECTORY=<outside>/.git/objects git add` writes the
// blob there, and `GIT_CONFIG_GLOBAL=<outside>/cfg` makes git read that
// file — enough to point `core.hooksPath` outside.
const GIT_UNRESOLVABLE_ENV_KEYS = new Set([
  'BASH_ENV',
  'ENV',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_ASKPASS',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_SYSTEM',
  'GIT_EDITOR',
  'GIT_DIFFTOOL_EXTCMD',
  'GIT_EXTERNAL_DIFF',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PAGER',
  'GIT_SEQUENCE_EDITOR',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
]);

// `GIT_CONFIG_KEY_<n>`/`GIT_CONFIG_VALUE_<n>` are the numbered half of git's
// environment config channel — equivalent to `-c <key>=<value>`.
const GIT_NUMBERED_CONFIG_ENV_PATTERN = /^GIT_CONFIG_(KEY|VALUE)_\d+$/;

const SHELL_WRAPPER_PROGRAMS = new Set(['bash', 'dash', 'ksh', 'sh', 'zsh']);

// Windows shells whose own grammar parses whatever follows them — caret and
// `%…%`/`!…!` rewriting (cmd.exe), backticks, here-strings, `-EncodedCommand`
// (PowerShell) — none of which this guard's POSIX text model can read before
// execution. An invocation of one carries a payload the analysis cannot
// resolve, so it fails closed on every Windows lane — including Git Bash
// sessions, where cmd.exe and PowerShell remain reachable programs; nested
// spellings (`bash -c 'cmd /c …'`) reach the same rule through the payload
// recursion. On POSIX hosts cmd.exe and Windows PowerShell do not exist and
// `pwsh` is an ordinary interpreter the guard does not model — the same
// stance as python or node — so the rule stays off there.
const WINDOWS_SHELL_PROGRAMS = new Set(['cmd', 'powershell', 'pwsh']);

// PowerShell relocates the session through its own cmdlets; `cd`/`chdir`/
// `pushd`/`popd` are among their aliases and dispatch through the ordinary
// chdir arm. `-Path`/`-LiteralPath` name the operand explicitly.
const POWERSHELL_LOCATION_PROGRAMS = new Set([
  'set-location',
  'sl',
  'push-location',
  'pop-location',
]);

// PowerShell mutates the process environment through spellings no POSIX
// assignment scan reads: `$env:NAME = value` / `${env:NAME} = value`
// (leadingEnvAssignmentKey requires a bare `NAME=`) and the static
// `[Environment]::SetEnvironmentVariable` API. A later git child inherits
// the mutation, so the whole command fails closed — but a READ
// (`echo $env:PATH`) carries no `=` and stays resolvable.
const POWERSHELL_ENV_MUTATION_PATTERNS = [
  /^\$\{?env:[A-Za-z_][A-Za-z0-9_]*\}?\s*\+?=(?!=)/i,
  /^\[Environment\]::SetEnvironmentVariable\s*\(/i,
];

// A quoted payload may be fused into a bundled `-c` option word.
function shellBundleRequestsCommand(flag: string): boolean {
  if (!flag.startsWith('-') || flag.startsWith('--')) return false;
  return flag.slice(1).includes('c');
}

const ENV_CHDIR_FLAGS = new Set(['-C', '--chdir']);
const ENV_VALUE_FLAGS = new Set(['-S', '--split-string', '-u', '--unset']);
const ENV_KNOWN_FLAG_ONLY = new Set([
  '-',
  '-0',
  '-i',
  '-v',
  '--null',
  '--ignore-environment',
  '--debug',
]);

// The subset of the flag-only options that start the child from an empty
// environment. `-` is GNU env's shorthand for `-i`. Bundled forms (`-iv`) are
// not exact members and already fail closed as unrecognized options.
const ENV_CLEARS_ENVIRONMENT = new Set(['-', '-i', '--ignore-environment']);

// Union of core shell-utils/shell.ts value-taking sudo options.
const SUDO_VALUE_FLAGS = new Set([
  '-C',
  '-D',
  '-T',
  '-g',
  '-h',
  '-p',
  '-r',
  '-t',
  '-u',
  '--chdir',
  '--close-from',
  '--command-timeout',
  '--group',
  '--host',
  '--prompt',
  '--role',
  '--type',
  '--user',
]);
const SUDO_CHDIR_FLAGS = new Set(['-D', '--chdir']);
// `sudo -R <rootfs>` runs the command under a different filesystem root, so
// no path the daemon resolves means what git will see.
const SUDO_CHROOT_FLAGS = new Set(['-R', '--chroot']);

const TIMEOUT_VALUE_FLAGS = new Set(['-k', '-s', '--kill-after', '--signal']);

// Programs that can point an existing in-boundary path at somewhere else.
// Running one earlier in the same command invalidates any containment the
// guard proves afterwards: `ln -s <outside> bait && git -C bait reset --hard`
// is checked while `bait` is still the original directory.
const PATH_RELINKING_PROGRAMS = new Set(['cp', 'ln', 'mv']);

// The cmd.exe spellings of the same capability (`mklink` also covers
// junctions/hardlinks, which point a name at another volume entirely).
const WIN32_PATH_RELINKING_PROGRAMS = new Set([
  ...PATH_RELINKING_PROGRAMS,
  'copy',
  'mklink',
  'move',
  'robocopy',
  'xcopy',
]);

// Archive extractors do not name the paths they write: the archive decides.
// Everything under their extraction directory is therefore suspect, which is
// the directory itself rather than any operand.
const PATH_EXTRACTING_PROGRAMS = new Set(['cpio', 'rsync', 'tar', 'unzip']);

// Programs whose own `-C` means something else entirely (`grep -C 5`,
// `tar -C dir`), so it must not read as a git relocation marker.
const PROGRAMS_WITH_OWN_C_FLAG = new Set([
  'cmake',
  'curl',
  'cpio',
  'diff',
  'grep',
  'install',
  'make',
  'patch',
  'rsync',
  'tar',
  'unzip',
]);

// Pinned to ToolNames.AGENT/WORKFLOW/CREATE_SUB_SESSION/SEND_MESSAGE in
// @qwen-code/qwen-code-core. The literals keep this module free of a core
// barrel import for this one set; daemon-git-worktree-guard.test.ts asserts
// the values match so a rename cannot silently desync this set.
const EXTERNAL_GUARD_UNSUPPORTED_TOOLS = new Set([
  'agent',
  'workflow',
  'create_sub_session',
  'send_message',
]);

const DYNAMIC_RELOCATION_DENIAL =
  'Daemon shell guard denied a mutating Git command with a dynamic repository location.';
const UNPARSEABLE_COMMAND_DENIAL =
  'Daemon shell guard denied a shell command that could not be parsed before execution.';
const EXPANDING_HEREDOC_DENIAL =
  "Daemon shell guard denied a shell command whose unquoted heredoc body can run commands during read-time expansion; quote the delimiter (<<'EOF') to keep the body literal.";
const CMD_REWRITE_SYNTAX_DENIAL =
  'Daemon shell guard denied a shell command containing cmd.exe rewrite syntax it cannot evaluate before execution.';
const WINDOWS_UNMODELLED_SYNTAX_DENIAL =
  'Daemon shell guard denied a shell command containing Windows shell syntax it cannot evaluate before execution.';
const UNRESOLVED_TARGET_DENIAL_PREFIX =
  'Daemon shell guard denied a mutating Git command with an unresolvable repository location: ';
const OUTSIDE_TARGET_DENIAL_PREFIX =
  'Daemon shell guard denied a mutating Git command outside the session working directory: ';
const UNDECIDABLE_PAYLOAD_DENIAL =
  'Daemon shell guard denied a shell command whose payload could not be resolved before execution.';
const UNRECOGNIZED_PROGRAM_DENIAL =
  'Daemon shell guard denied a shell command that may run a relocated Git command through an unrecognized program.';
const SHADOW_REMOVAL_DENIAL =
  'Daemon shell guard denied a shell command that removes a tracked shell definition in a way it cannot model.';
const PROMPTLESS_PROVIDER_DENIAL =
  'Managed external tool guard cannot consult an external provider without an active prompt binding.';

const MAX_PAYLOAD_RECURSION_DEPTH = 3;

interface TrustedDaemonToolGuardRequest
  extends ExternalToolGuardPrepareRequest {
  readonly effectiveCwd: string;
}

const UNVERIFIABLE_SCOPE_DENIAL_PREFIX =
  'Daemon shell guard could not establish the execution directory of this call: ';
// The refusal names the boundary it enforced: a caller that retries elsewhere,
// or hands the command to a fresh session, only moves the same denial. It
// speaks about the directory, not the caller: a session whose own effective
// directory moved outside the tracked one is refused the same way.
const UNVERIFIABLE_SCOPE_DENIAL_HINT =
  ' (a command runs only inside the session working directory or a worktree that session owns)';

interface GuardToken {
  readonly text: string;
  readonly dynamic: boolean;
  // Operand of a redirection (`> out`, `<<< payload`). It is scanned for
  // relocation markers — a here-string carries a whole command — but it is
  // never argv, so payload joins (`eval …`, `env -S …`) must skip it.
  readonly redirect?: boolean;
  // A bare digit before a redirection: a file descriptor or an argv word,
  // indistinguishable here.
  readonly ambiguousFd?: boolean;
}

interface GitEnvRelocation {
  readonly target: string;
  readonly kind: 'cwd' | 'git-dir' | 'work-tree';
}

interface PrefixState {
  readonly relocations: GitEnvRelocation[];
  unresolved: boolean;
  // `env -i` / `--ignore-environment` wipe the inherited environment, so a
  // later shell child receives none of the parent's `export -f` functions.
  clearsEnvironment?: boolean;
  // Environment names removed by `env -u` / `--unset`. A bash `export -f foo`
  // travels as a `BASH_FUNC_foo%%` entry, so unsetting it strips the function
  // from the child even though the environment is otherwise intact.
  unsetEnvKeys?: Set<string>;
  // `env BASHOPTS=lastpipe …` arms lastpipe for the child shell: the final
  // pipeline stage runs in the current shell, so a `cd` behind a pipe outlives
  // it and the subshell scoping this guard relies on no longer holds.
  armsLastpipe?: boolean;
}

// Bash exports a function `foo` as a `BASH_FUNC_foo%%` (4.3+) or
// `BASH_FUNC_foo()` (older) environment entry; an `env -u` of that entry drops
// the function from the child even though `-u` names an ordinary key.
function envUnsetRemovesFunction(name: string, state: PrefixState): boolean {
  const keys = state.unsetEnvKeys;
  return (
    keys !== undefined &&
    (keys.has(`BASH_FUNC_${name}%%`) || keys.has(`BASH_FUNC_${name}()`))
  );
}

type GuardDenial = { allowed: false; reason: string };

function sanitizeDenialPath(
  value: string,
  prefix: string,
  suffix = '',
): string {
  // Mirror containsUnsafeExternalToolGuardControlCharacter: control
  // characters would convert a clean denial into an invalid guard result.
  const stripped = [...value]
    .filter((character) => {
      const code = character.charCodeAt(0);
      return (
        code >= 0x20 &&
        !(code >= 0x7f && code <= 0x9f) &&
        code !== 0x2028 &&
        code !== 0x2029
      );
    })
    .join('');
  const budget =
    EXTERNAL_TOOL_GUARD_MAX_DENIAL_REASON_CHARS - prefix.length - suffix.length;
  if (stripped.length <= budget) return stripped;
  return `${stripped.slice(0, Math.max(1, budget - 1))}…`;
}

function denyDynamicRelocation(): GuardDenial {
  return { allowed: false, reason: DYNAMIC_RELOCATION_DENIAL };
}

function denyTarget(prefix: string, target: string, suffix = ''): GuardDenial {
  return {
    allowed: false,
    reason: `${prefix}${sanitizeDenialPath(target, prefix, suffix)}${suffix}`,
  };
}

// `{a,b}` is expanded by the shell after this parse, so `git {-C,<outside>}
// reset --hard` reaches git as a relocation the token scan never saw.
const BRACE_EXPANSION_PATTERN = /\{[^{}]*,[^{}]*\}/;

function isDynamicPathValue(token: GuardToken | undefined): boolean {
  return (
    token === undefined ||
    token.dynamic ||
    token.text.includes('`') ||
    token.text.startsWith('~') ||
    BRACE_EXPANSION_PATTERN.test(token.text)
  );
}

// `+=` appends to whatever the variable already holds, so the resulting value
// cannot be resolved from this token alone; it is reported like any other
// assignment and `recordEnvAssignment` marks it unresolved.
function leadingEnvAssignmentKey(token: string): string | null {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec(token);
  return match ? match[1]! : null;
}

function isAppendAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*\+=/.test(token);
}

function executableBaseName(token: GuardToken): string {
  const base = token.text.split(/[\\/]/).pop() ?? token.text;
  return base.toLowerCase().replace(/\.exe$/i, '');
}

// `(` opens a subshell; `<(`/`>(` open a process substitution. All three are
// closed by a `)` that arrives on its own, so all three must raise the depth
// or that `)` pops a scope that was never opened.
const SUBSHELL_OPENING_OPERATORS: ReadonlySet<string> = new Set([
  '(',
  '<(',
  '>(',
]);

const REDIRECT_OPERATORS = new Set([
  '<',
  '>',
  '>>',
  '<<',
  '<<<',
  '<>',
  '>&',
  '<&',
  '>|',
  '&>',
  '&>>',
]);

interface GuardRun {
  readonly tokens: GuardToken[];
  // `( … )` nesting level. A subshell's `cd` does not outlive its parentheses.
  readonly depth: number;
}

interface TokenizedSegment {
  readonly runs: GuardRun[];
  // `splitCommands` cuts on `&&`/`;` without regard for parentheses, so the
  // paren nesting has to be carried from one segment to the next.
  readonly endDepth: number;
}

// On Windows a backslash is a path separator, not a shell escape, when the
// session executes through cmd.exe or PowerShell — the shell
// getShellConfiguration() selects from the environment — so
// `git -C C:\repo\sub` must reach the analysis with its separators intact.
// POSIX tokenisation would consume each unquoted `\x` as an escape for `x`,
// mangling the path into a relative word. Escape the backslash itself and
// let the following character keep its ordinary role — whitespace still
// separates words and operators still delimit, exactly as cmd.exe splits the
// executed argv. Escaping the following character along with the backslash
// would glue the next word into the path (`C:\repo\ status` as one token),
// letting a `-C`/`--git-dir`/`-c` placed after a trailing separator hide
// inside the first relocation's value. Inside double quotes every backslash
// is doubled instead: the POSIX tokenizer keeps backslashes literal there
// except before another backslash or a quote — exactly the two characters
// that are NOT escapes for cmd.exe and PowerShell — and a `"` closes the
// region unconditionally on those lanes. Consuming `\"` as a POSIX escape
// pair leaves the region open for the splitter and hides every separator
// after it; single-quoted bodies already keep backslashes literal under
// POSIX rules, so they are left alone. A `$'…'` body starts with `$`,
// marking its token dynamic either way. Git Bash sessions execute
// through bash, whose backslash escapes the POSIX tokeniser already models,
// so the rewrite stays off there — applying it would split words the
// executed argv keeps glued.
const WINDOWS_CMD_BOUNDARY_CHARS = new Set([
  ' ',
  '\t',
  ';',
  '|',
  '&',
  '<',
  '>',
  '(',
  ')',
]);

export function preserveWindowsPathSeparators(
  segment: string,
  platform: string = process.platform,
  shell: ShellType = getShellConfiguration().shell,
): string {
  if (platform !== 'win32' || shell === 'bash') return segment;
  let single = false;
  let double = false;
  let out = '';
  for (let index = 0; index < segment.length; index++) {
    const character = segment[index]!;
    if (single) {
      if (character === "'") single = false;
      out += character;
      continue;
    }
    if (double) {
      if (character === '"') {
        double = false;
      } else if (character === '\\') {
        out += '\\\\';
        continue;
      }
      out += character;
      continue;
    }
    if (character === "'") {
      single = true;
      out += character;
      continue;
    }
    if (character === '"') {
      double = true;
      out += character;
      continue;
    }
    if (character === '\\') {
      const next = segment[index + 1];
      out +=
        next !== undefined && WINDOWS_CMD_BOUNDARY_CHARS.has(next)
          ? '"\\\\"'
          : '\\\\';
      continue;
    }
    out += character;
  }
  return out;
}

// cmd.exe rewrites the command line before executing it: outside double
// quotes a caret escapes the next character (`^-C` executes as `-C`, and
// `^"` becomes a literal quote that desyncs any quote tracking), and
// `%…%`/`!…!` pairs expand variables at execution time — the pair forms
// inside double quotes too. The POSIX tokeniser reads all three as literal
// text, so the executed argv can carry a relocation the analysis never saw
// (`git ^-C <outside> reset --hard` analyses as cwd-local but executes
// relocated). Any command containing such syntax is denied rather than
// guessed at. A caret inside double quotes is literal in cmd.exe as
// it is for the tokeniser, and a lone `%` or `!` names no expansion, so
// those stay resolvable. PowerShell keeps carets literal and does not
// expand `%…%`/`!…!`; bash sessions execute through a shell the POSIX
// tokeniser already models — both are exempt.
export function containsCmdRewriteSyntax(
  segment: string,
  platform: string = process.platform,
  shell: ShellType = getShellConfiguration().shell,
): boolean {
  if (platform !== 'win32' || shell !== 'cmd') return false;
  let doubleQuoted = false;
  let percents = 0;
  let bangs = 0;
  for (const character of segment) {
    if (character === '"') {
      doubleQuoted = !doubleQuoted;
      continue;
    }
    if (character === '^' && !doubleQuoted) return true;
    if (character === '%') percents++;
    else if (character === '!') bangs++;
  }
  return percents >= 2 || bangs >= 2;
}

// Syntax whose meaning in the executing Windows shell diverges from the
// POSIX text model every analysis stage reads, so the command is denied
// rather than parsed through a model known to misread it. The scan tracks
// only the quote states the model and the lane agree on.
//
// Both lanes: a lone `&` (cmd.exe runs the next command in the SAME shell
// where the model subshells it; PowerShell reads it as the call operator,
// which desyncs the segment split) and `( … )` (cmd.exe grouping persists
// `cd` changes the model scopes away; PowerShell subexpressions — including
// `$( … )` and `@( … )` — are not the model's command substitution).
//
// cmd.exe only: `#` is an ordinary argv character the model truncates as a
// comment; `;` separates arguments, never commands, but the model splits
// commands on it; single quotes are not quotes, so the model would strip
// them and resolve a different filesystem name than the executed argv
// carries; and a line that both begins and ends with a double quote is
// re-stripped by `cmd /d /s /c` before execution whenever an inner quote
// remains. PowerShell only: `--%` hands the rest of the line to the native
// command verbatim with `%VAR%` expansion, and `''` inside a single-quoted
// body spells one literal quote where the model joins the two parts.
// `&&`, `||`, `|` and paired `%`/`!`/caret forms stay out: the lanes the
// model reads them on agree with it (the cmd.exe rewrite gate owns the
// paired forms, and PowerShell pipelines are scoped where segments are).
export function containsUnmodelledWindowsSyntax(
  command: string,
  platform: string = process.platform,
  shell: ShellType = getShellConfiguration().shell,
): boolean {
  if (platform !== 'win32' || shell === 'bash') return false;
  const trimmed = command.trim();
  if (
    shell === 'cmd' &&
    trimmed.length > 1 &&
    trimmed.startsWith('"') &&
    trimmed.endsWith('"') &&
    trimmed.slice(1, -1).includes('"')
  ) {
    return true;
  }
  let single = false;
  let double = false;
  for (let index = 0; index < command.length; index++) {
    const character = command[index]!;
    if (single) {
      if (character === "'") {
        if (shell === 'powershell' && command[index + 1] === "'") return true;
        single = false;
      }
      continue;
    }
    if (double) {
      if (character === '"') double = false;
      continue;
    }
    if (character === "'") {
      if (shell === 'cmd') return true;
      single = true;
      continue;
    }
    if (character === '"') {
      double = true;
      continue;
    }
    if (character === '(' || character === ')') return true;
    if (character === '&') {
      if (command[index + 1] === '&') {
        index++;
        continue;
      }
      // `2>&1` / `>&2` / `&>file` — a `&` adjacent to a redirection operator
      // is file-descriptor plumbing, not a command separator, with the same
      // meaning in cmd.exe, PowerShell and bash. The same exceptions
      // readTopLevelSeparators and core splitCommands already make.
      if (command[index + 1] === '>') {
        index += command[index + 2] === '>' ? 2 : 1;
        continue;
      }
      const previous = command[index - 1];
      if (previous === '>' || previous === '<') continue;
      return true;
    }
    if (shell === 'cmd' && (character === '#' || character === ';')) {
      return true;
    }
    if (shell === 'powershell' && command.startsWith('--%', index)) {
      return true;
    }
    if (
      shell === 'powershell' &&
      POWERSHELL_ENV_MUTATION_PATTERNS.some((pattern) =>
        pattern.test(command.slice(index)),
      )
    ) {
      return true;
    }
  }
  return false;
}

function tokenizeSegment(
  segment: string,
  startDepth: number,
): TokenizedSegment | null {
  let parsed: ReturnType<typeof parse>;
  try {
    // The caller already normalized the whole command text once; re-running
    // the Windows pre-pass per segment is what let the stages disagree.
    parsed = parse(segment, (key) => `$${key}`);
  } catch {
    return null;
  }
  // ANSI-C byte and Unicode escapes can parse to different path bytes than
  // bash executes. The parsed tokens cannot establish the actual target,
  // so these segments fail closed.
  if (hasByteValuedAnsiCEscape(segment)) return null;
  let depth = startDepth;
  const runs: GuardRun[] = [{ tokens: [], depth }];
  let redirectOperand = false;
  for (let index = 0; index < parsed.length; index++) {
    const token = parsed[index];
    if (typeof token === 'string') {
      const isRedirectOperand = redirectOperand;
      redirectOperand = false;
      // A `$(...)` substitution arrives as a string ending in `$` followed
      // by an `(` operator. Consume the whole body as one opaque dynamic
      // token so the assignment/flag it belongs to keeps its place instead
      // of being severed into a separate run.
      if (token.endsWith('$')) {
        const next = parsed[index + 1];
        if (
          next !== null &&
          typeof next === 'object' &&
          'op' in next &&
          next.op === '('
        ) {
          let depth = 0;
          index++;
          for (; index < parsed.length; index++) {
            const inner = parsed[index];
            if (inner !== null && typeof inner === 'object' && 'op' in inner) {
              if (inner.op === '(') depth++;
              else if (inner.op === ')') {
                depth--;
                if (depth === 0) break;
              }
            }
          }
          runs.at(-1)!.tokens.push({
            text: token,
            dynamic: true,
            ...(isRedirectOperand ? { redirect: true } : {}),
          });
          continue;
        }
      }
      runs.at(-1)!.tokens.push({
        text: token,
        dynamic: token.includes('$') || token.includes('`'),
        ...(isRedirectOperand ? { redirect: true } : {}),
      });
      continue;
    }
    if (token === null || typeof token !== 'object') return null;
    if ('comment' in token) break;
    if (!('op' in token)) return null;
    const op = token.op;
    if (op === 'glob') {
      // Glob expansion is resolved by the shell at runtime; the daemon
      // cannot evaluate it statically.
      const pattern =
        'pattern' in token && typeof token.pattern === 'string'
          ? token.pattern
          : '';
      runs.at(-1)!.tokens.push({ text: pattern, dynamic: true });
      continue;
    }
    if (SUBSHELL_OPENING_OPERATORS.has(op)) {
      redirectOperand = false;
      depth++;
      runs.push({ tokens: [], depth });
      continue;
    }
    if (op === ')') {
      depth = Math.max(0, depth - 1);
      runs.push({ tokens: [], depth });
      continue;
    }
    if (REDIRECT_OPERATORS.has(op)) {
      // The operand stays in the run — a here-string (`sh <<< 'git -C … reset
      // --hard'`) carries an executable payload — but it is flagged so no
      // payload join mistakes it for argv. An `N>` file descriptor prefix is
      // part of the redirection too, never a word of the command.
      const tokens = runs.at(-1)!.tokens;
      const previous = tokens.at(-1);
      if (previous && !previous.redirect && /^\d+$/.test(previous.text)) {
        // `2>file` makes it a file descriptor, `git -C 2 > file` makes it a
        // real argv word, and the token stream cannot tell them apart — so
        // it is marked ambiguous and the analysis fails closed.
        tokens[tokens.length - 1] = { ...previous, ambiguousFd: true };
      }
      redirectOperand = true;
      continue;
    }
    runs.push({ tokens: [], depth });
  }
  return { runs: runs.filter((run) => run.tokens.length > 0), endDepth: depth };
}

/**
 * Substitute `$NAME`/`${NAME}` from assignments made earlier in this same
 * command. `X=git; Y='-C <outside> reset --hard'; $X $Y` is a relocation the
 * literal token scan cannot see, but the values are right there.
 */
function expandShellLocals(
  token: GuardToken,
  shellLocals: ReadonlyMap<string, GuardToken>,
): GuardToken {
  if (!token.dynamic || shellLocals.size === 0) return token;
  let resolved = true;
  const text = token.text.replace(
    /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g,
    (match, name: string) => {
      const local = shellLocals.get(name);
      if (local === undefined || local.dynamic) {
        resolved = false;
        return match;
      }
      return local.text.slice(local.text.indexOf('=') + 1);
    },
  );
  if (text === token.text) return token;
  return { text, dynamic: !resolved };
}

// Rebuilding a payload from tokens loses the quoting that made a value one
// argv word, so a path with a space would re-parse as several words and the
// `-C` value would silently shrink. Re-quote anything that would split.
function quoteForRejoin(text: string): string {
  if (text.length === 0) return "''";
  if (!/[\s"'`$\\|&;<>()*?[\]{}!#~]/.test(text)) return text;
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

// `eval` concatenates its arguments and re-parses the result as shell text,
// so its payload must be joined verbatim.
function joinTokenTexts(tokens: GuardToken[]): string {
  return tokens
    .filter((token) => !token.redirect)
    .map((token) => token.text)
    .join(' ');
}

// Rebuilding a command line out of separate argv words is the opposite case:
// a value that was one word only because it was quoted has to stay one word,
// or a path with a space re-parses as several and a `-C` value silently
// shrinks.
function joinArgvTexts(tokens: GuardToken[]): string {
  return tokens
    .filter((token) => !token.redirect)
    .map((token) => quoteForRejoin(token.text))
    .join(' ');
}

function hasGitRelocationMarker(tokens: GuardToken[]): boolean {
  return tokens.some((token) => {
    if (token.text === '-C' || token.text.startsWith('-C')) return true;
    if (/^--(?:git-dir|work-tree)(?:=|$)/.test(token.text)) return true;
    const key = leadingEnvAssignmentKey(token.text);
    return (
      key !== null &&
      (GIT_DIR_ENV_KEYS.has(key) ||
        GIT_WORK_TREE_ENV_KEYS.has(key) ||
        // `PATH=`/`GIT_EXEC_PATH=` choose which git binary runs — a relocation
        // the direct path already denies, so the wrapper backstop must too.
        GIT_PROGRAM_ENV_KEYS.has(key))
    );
  });
}

// A static token scan cannot prove what an unrecognized program executes.
// When the run still references git and carries a relocation marker —
// possibly inside a quoted payload such as `su -c 'git -C ...'` — fail
// closed instead of letting the program word short-circuit the analysis.
// Case-insensitive because `executableBaseName` lowercases too, so on a
// case-insensitive filesystem `nice GIT …` runs the same binary.
const GIT_WORD_PATTERN = /\bgit\b/i;
// A `cd`/`pushd` inside such a payload relocates the git that follows it just
// as effectively as a `-C` flag (`su -c 'cd <outside> && git reset --hard'`).
const TEXT_RELOCATION_MARKER_WITHOUT_C_PATTERN =
  /(^|\s)(--git-dir=?|--work-tree=?|-execdir)|(^|[\s;&|(){}])(cd|chdir|pushd)([\s;&|]|$)|(^|[\s;&|(){}])(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_EXEC_PATH|PATH)\+?=/;
const TEXT_RELOCATION_MARKER_PATTERN =
  /(^|\s)(-C|--git-dir=?|--work-tree=?|-execdir)|(^|[\s;&|(){}])(cd|chdir|pushd)([\s;&|]|$)|(^|[\s;&|(){}])(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_EXEC_PATH|PATH)\+?=/;

// Assignments that decide WHICH git binary the run executes. The guard
// classifies the program word `git` and then reasons about paths; if the
// binary itself is chosen by the command, that reasoning proves nothing.
const GIT_PROGRAM_ENV_KEYS = new Set(['GIT_EXEC_PATH', 'PATH']);

function recordEnvAssignment(token: GuardToken, state: PrefixState): void {
  const rawKey = leadingEnvAssignmentKey(token.text);
  if (rawKey === null) return;
  // Environment variable names are case-insensitive to cmd.exe and
  // PowerShell — `git_dir` and `GIT_DIR` are one variable, and git reads
  // the uppercase spelling — so fold before matching. POSIX lanes keep
  // case: there `git_dir` names no variable git reads.
  const key =
    process.platform === 'win32' && getShellConfiguration().shell !== 'bash'
      ? rawKey.toUpperCase()
      : rawKey;
  if (key === 'BASH_ENV' || key === 'ENV') {
    const value = token.text.slice(token.text.indexOf('=') + 1);
    if (!token.dynamic && !isAppendAssignment(token.text) && value === '')
      return;
    state.unresolved = true;
    return;
  }
  if (
    GIT_PROGRAM_ENV_KEYS.has(key) ||
    GIT_UNRESOLVABLE_ENV_KEYS.has(key) ||
    GIT_NUMBERED_CONFIG_ENV_PATTERN.test(key)
  ) {
    state.unresolved = true;
    return;
  }
  // BASHOPTS/SHELLOPTS seed the child shell's option set. `lastpipe` moves
  // the final pipeline stage into the current shell, breaking the subshell
  // scoping the pipeline analysis relies on; a dynamic value could carry it
  // unreadably, so both shapes fail closed downstream.
  if (key === 'BASHOPTS' || key === 'SHELLOPTS') {
    const value = token.text.slice(token.text.indexOf('=') + 1);
    if (token.dynamic || value.split(':').includes('lastpipe')) {
      state.armsLastpipe = true;
    }
    return;
  }
  if (!GIT_DIR_ENV_KEYS.has(key) && !GIT_WORK_TREE_ENV_KEYS.has(key)) return;
  const value = token.text.slice(token.text.indexOf('=') + 1);
  if (
    token.dynamic ||
    isAppendAssignment(token.text) ||
    isDynamicPathValue({ text: value, dynamic: false })
  ) {
    state.unresolved = true;
    return;
  }
  state.relocations.push({
    target: value,
    // GIT_COMMON_DIR and GIT_INDEX_FILE cannot be mapped onto a repository
    // root the way `--git-dir` targets are; checking the concrete path they
    // name is the conservative approximation.
    kind: GIT_WORK_TREE_ENV_KEYS.has(key) ? 'work-tree' : 'git-dir',
  });
}

function attachedChdirValue(
  flag: string,
  set: ReadonlySet<string>,
): string | undefined {
  for (const candidate of set) {
    if (candidate.startsWith('--') && flag.startsWith(`${candidate}=`)) {
      return flag.slice(candidate.length + 1);
    }
    if (
      candidate.length === 2 &&
      flag.startsWith(candidate) &&
      flag.length > candidate.length
    ) {
      return flag.slice(candidate.length);
    }
  }
  return undefined;
}

function recordChdirValue(
  value: GuardToken | undefined,
  state: PrefixState,
): void {
  if (isDynamicPathValue(value)) {
    state.unresolved = true;
    return;
  }
  state.relocations.push({ target: value!.text, kind: 'cwd' });
}

interface WrapperScan {
  next: number;
  payload?: string;
  undecidable?: boolean;
}

function consumeEnvWrapper(
  run: GuardToken[],
  start: number,
  state: PrefixState,
): WrapperScan {
  let index = start + 1;
  while (index < run.length) {
    const token = run[index]!;
    if (token.dynamic) {
      state.unresolved = true;
      index++;
      continue;
    }
    if (token.text === '--') {
      index++;
      break;
    }
    if (ENV_KNOWN_FLAG_ONLY.has(token.text)) {
      if (ENV_CLEARS_ENVIRONMENT.has(token.text)) {
        state.clearsEnvironment = true;
      }
      index++;
      continue;
    }
    if (ENV_CHDIR_FLAGS.has(token.text)) {
      recordChdirValue(run[index + 1], state);
      index += 2;
      continue;
    }
    const attached = attachedChdirValue(token.text, ENV_CHDIR_FLAGS);
    if (attached !== undefined) {
      recordChdirValue({ text: attached, dynamic: false }, state);
      index++;
      continue;
    }
    if (token.text === '-S' || token.text === '--split-string') {
      const payloadToken = run[index + 1];
      if (payloadToken === undefined) return { next: run.length };
      // Mirrors the `-c` payload rule: a payload the daemon cannot read is
      // undecidable, not absent.
      if (payloadToken.dynamic) return { next: run.length, undecidable: true };
      const rest = joinArgvTexts(run.slice(index + 2));
      return {
        next: run.length,
        payload: rest ? `${payloadToken.text} ${rest}` : payloadToken.text,
      };
    }
    // `env -S'cmd'` / `env -iS'cmd'`: the payload is fused into the flag
    // token after the `S`, exactly as `sh -c'cmd'` fuses its own.
    if (/^-[A-Za-z]*S/.test(token.text) && !token.text.startsWith('--')) {
      const fused = token.text.slice(token.text.indexOf('S') + 1);
      if (fused.length > 0) {
        const rest = joinArgvTexts(run.slice(index + 1));
        return {
          next: run.length,
          payload: rest ? `${fused} ${rest}` : fused,
        };
      }
      // `env -iS 'cmd'`: the bundle ends at `S`, so the payload is the next
      // argv entry — the same rule `sh -lc 'cmd'` follows.
      const payloadToken = run[index + 1];
      if (payloadToken === undefined) return { next: run.length };
      if (payloadToken.dynamic) return { next: run.length, undecidable: true };
      const rest = joinArgvTexts(run.slice(index + 2));
      return {
        next: run.length,
        payload: rest ? `${payloadToken.text} ${rest}` : payloadToken.text,
      };
    }
    if (ENV_VALUE_FLAGS.has(token.text)) {
      // Only `-u`/`--unset` reach here (`-S`/`--split-string` returned above);
      // remember the removed key so a stripped `BASH_FUNC_*` is honoured.
      const removed = run[index + 1];
      if (removed !== undefined && !removed.dynamic) {
        (state.unsetEnvKeys ??= new Set()).add(removed.text);
      }
      index += 2;
      continue;
    }
    // `env -uNAME` / `--unset=NAME` carry their value in the same token, so
    // they consume nothing further and must not look unrecognized.
    if (
      /^-u./.test(token.text) ||
      token.text.startsWith('--unset=') ||
      token.text.startsWith('--split-string=')
    ) {
      if (token.text.startsWith('--split-string=')) {
        const fused = token.text.slice('--split-string='.length);
        const rest = joinArgvTexts(run.slice(index + 1));
        return { next: run.length, payload: rest ? `${fused} ${rest}` : fused };
      }
      const removedName = token.text.startsWith('--unset=')
        ? token.text.slice('--unset='.length)
        : token.text.slice(2);
      (state.unsetEnvKeys ??= new Set()).add(removedName);
      index++;
      continue;
    }
    if (leadingEnvAssignmentKey(token.text) !== null) {
      recordEnvAssignment(token, state);
      index++;
      continue;
    }
    if (token.text.startsWith('-')) {
      // Unrecognized env option before the program: fail closed rather than
      // guess whether it consumes the next token.
      state.unresolved = true;
      index++;
      continue;
    }
    break;
  }
  return { next: index };
}

function consumeSudoWrapper(
  run: GuardToken[],
  start: number,
  state: PrefixState,
): WrapperScan {
  let index = start + 1;
  while (index < run.length) {
    const token = run[index]!;
    if (token.dynamic) {
      state.unresolved = true;
      index++;
      continue;
    }
    if (leadingEnvAssignmentKey(token.text) !== null) {
      recordEnvAssignment(token, state);
      index++;
      continue;
    }
    if (!token.text.startsWith('-')) break;
    if (SUDO_CHDIR_FLAGS.has(token.text)) {
      recordChdirValue(run[index + 1], state);
      index += 2;
      continue;
    }
    if (
      SUDO_CHROOT_FLAGS.has(token.text) ||
      token.text.startsWith('--chroot=') ||
      /^-R./.test(token.text)
    ) {
      state.unresolved = true;
      index += SUDO_CHROOT_FLAGS.has(token.text) ? 2 : 1;
      continue;
    }
    const attached = attachedChdirValue(token.text, SUDO_CHDIR_FLAGS);
    if (attached !== undefined) {
      recordChdirValue({ text: attached, dynamic: false }, state);
      index++;
      continue;
    }
    if (SUDO_VALUE_FLAGS.has(token.text)) {
      index += 2;
      continue;
    }
    index++;
  }
  return { next: index };
}

function consumeTimeoutWrapper(run: GuardToken[], start: number): number {
  let index = start + 1;
  while (index < run.length) {
    const token = run[index]!;
    if (!token.text.startsWith('-')) break;
    if (TIMEOUT_VALUE_FLAGS.has(token.text) && !token.text.includes('=')) {
      index += 2;
      continue;
    }
    index++;
  }
  // The duration operand.
  if (index < run.length) index++;
  return index;
}

type ShellWrapperScan =
  | { kind: 'none' }
  | { kind: 'static'; payload: string; armsLastpipe?: boolean }
  | { kind: 'dynamic' };

// The next real argv entry: a redirection between the flag and its payload
// (`sh -c > /dev/null 'cmd'`) is not the payload.
function nextArgvIndex(run: GuardToken[], from: number): number {
  let index = from;
  while (
    index < run.length &&
    (run[index]!.redirect || run[index]!.ambiguousFd)
  ) {
    index++;
  }
  return index;
}

// `-c` selects command mode but does not end option parsing. Keep option
// values and the payload on the same argv walk, including short-flag bundles.
function consumeShellWrapper(
  run: GuardToken[],
  start: number,
): ShellWrapperScan {
  let index = nextArgvIndex(run, start + 1);
  let commandMode = false;
  let armsLastpipe = false;
  while (index < run.length) {
    const token = run[index]!;
    if (token.dynamic) return { kind: 'dynamic' };
    if (token.text === '--' || token.text === '-') {
      index = nextArgvIndex(run, index + 1);
      break;
    }
    if (token.text.startsWith('--')) {
      index = nextArgvIndex(run, index + 1);
      continue;
    }
    if (!token.text.startsWith('-') && !token.text.startsWith('+')) break;
    if (shellBundleRequestsCommand(token.text)) {
      const remainder = token.text.slice(token.text.indexOf('c') + 1);
      if (remainder.length > 0 && !/^[A-Za-z]+$/.test(remainder)) {
        return { kind: 'static', payload: remainder, armsLastpipe };
      }
    }
    let nextIndex = nextArgvIndex(run, index + 1);
    for (const flag of token.text.slice(1)) {
      if (flag === 'c') commandMode = token.text.startsWith('-');
      if (flag !== 'o' && flag !== 'O') continue;
      const value = run[nextIndex];
      if (value === undefined || value.dynamic) return { kind: 'dynamic' };
      if (token.text.startsWith('-') && value.text === 'lastpipe') {
        armsLastpipe = true;
      }
      nextIndex = nextArgvIndex(run, nextIndex + 1);
    }
    index = nextIndex;
  }
  if (!commandMode) return { kind: 'none' };
  const payload = run[index];
  if (payload?.dynamic) return { kind: 'dynamic' };
  return { kind: 'static', payload: payload?.text ?? '', armsLastpipe };
}

type RunAnalysis =
  | { kind: 'git'; tokens: GuardToken[]; state: PrefixState }
  | {
      kind: 'payload';
      payload: string;
      state: PrefixState;
      propagatesCwd: boolean;
      // Only bash imports functions marked with `export -f`; dash/sh/zsh/ksh
      // resolve the external program instead.
      importsExportedFunctions?: boolean;
    }
  | {
      kind: 'cd';
      variant: 'cd' | 'popd' | 'pushd';
      target?: GuardToken;
      physical?: boolean;
    }
  | { kind: 'dynamic-program'; rest: GuardToken[]; state: PrefixState }
  | { kind: 'export'; state: PrefixState; operands: GuardToken[] }
  | { kind: 'all-export'; state: PrefixState }
  | { kind: 'all-export-off'; state: PrefixState }
  | { kind: 'undecidable' }
  | { kind: 'other'; state: PrefixState; assignmentsOnly: boolean };

// Shell keywords that can lead a split segment without changing what
// executes: `if true; then git ...` arrives as a `then git ...` segment
// because the split happens on `;`/`&&`. Skipping them keeps the real
// program under analysis; bare terminators (`fi`, `done`, ...) leave an
// empty run that classifies as safe.
const LEADING_SHELL_KEYWORDS = new Set([
  '{',
  '}',
  '!',
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'for',
  'do',
  'done',
  'while',
  'until',
  'in',
  'case',
  'esac',
  'time',
  'coproc',
]);

// Builtins that declare variables. `export`/`declare -x`/`typeset -x` put the
// assignment in the environment of every later command in this shell, so a
// GIT_* relocation declared here outlives its own run. `readonly`/`local` are
// treated the same way: over-approximating an assignment as exported can only
// deny, never allow.
const EXPORT_BUILTINS = new Set([
  'declare',
  'export',
  'local',
  'readonly',
  'typeset',
]);

// `cd`/`pushd` options that precede the directory operand. Consuming one as
// the target would resolve containment against `<cwd>/-P` instead of the
// directory the shell actually enters.
const CHDIR_OPTION_PATTERN = /^-[LPe@qs]+$/;

// cmd.exe accepts CD/CHDIR/PUSHD with no delimiter before the operand —
// `cd..`, `cd\dir`, `cd/d X` — and PowerShell resolves the same
// delimiter-less `cd..`/`cd\` spellings. The POSIX word split reads those
// as one foreign program word (`cd..`), or splits them on the backslash and
// reports the operand as the program word (`cd\dir` → `dir`), so the move
// the shell really makes is never tracked. Split the operand back off at
// the program-word position before the dispatch looks at it.
const FUSED_CHDIR_PATTERN = /^(cd|chdir|pushd|popd)([./\\].*)$/i;

function splitFusedWindowsChdirs(run: GuardToken[]): GuardToken[] {
  for (let index = 0; index < run.length; index++) {
    const token = run[index]!;
    if (token.redirect || token.ambiguousFd) continue;
    if (leadingEnvAssignmentKey(token.text) !== null) continue;
    if (LEADING_SHELL_KEYWORDS.has(token.text)) continue;
    const match = token.dynamic ? null : FUSED_CHDIR_PATTERN.exec(token.text);
    if (match === null) return run;
    const replacement = run.slice();
    replacement.splice(
      index,
      1,
      { text: match[1]!, dynamic: false },
      { text: match[2]!, dynamic: false },
    );
    return replacement;
  }
  return run;
}

function findChdirTarget(
  run: GuardToken[],
  start: number,
  variant: 'cd' | 'popd' | 'pushd',
  windows = false,
): GuardToken | undefined {
  let index = start;
  while (index < run.length) {
    const token = run[index]!;
    if (token.text === '--') return run[index + 1];
    // cmd.exe `cd /D <dir>` also switches the drive; `/D` is an option, not
    // the directory.
    if (windows && /^\/[dD]$/.test(token.text)) {
      index++;
      continue;
    }
    if (variant === 'cd' && CHDIR_OPTION_PATTERN.test(token.text)) {
      index++;
      continue;
    }
    // `cd -` (previous directory), `pushd +N`/`-N` (stack rotation) and any
    // unrecognized option land somewhere unresolvable: report no target so
    // the caller drops the tracked cwd.
    if (/^[-+]/.test(token.text)) return undefined;
    return token;
  }
  return undefined;
}

// `set -a` / `set -o allexport` puts every later assignment in the
// environment, so plain `GIT_DIR=…` runs stop being shell-local.
function requestsAllExport(run: GuardToken[], start: number): boolean {
  for (let index = start; index < run.length; index++) {
    const token = run[index]!;
    const text = token.text;
    // `set -o $OPT` can request allexport without naming it.
    if (token.dynamic) return true;
    if (text === '-o' || text === '--') {
      if (run[index + 1]?.text === 'allexport') return true;
      continue;
    }
    if (text === 'allexport' || text === '--allexport') return true;
    if (/^-[a-zA-Z]*a/.test(text)) return true;
  }
  return false;
}

// `set +a` / `set +o allexport` turn it back off.
function disablesAllExport(run: GuardToken[], start: number): boolean {
  for (let index = start; index < run.length; index++) {
    const text = run[index]!.text;
    if (text === '+o' && run[index + 1]?.text === 'allexport') return true;
    if (/^\+[a-zA-Z]*a/.test(text)) return true;
  }
  return false;
}

/**
 * `alias name='body'` and `name() { body; }` both defer a command: the body
 * runs where the *later* bare word appears, not where it was written.
 */
/**
 * The word that actually names the program, i.e. the first token that is not
 * a leading assignment or a shell keyword. `X=1 g` runs `g`.
 */
function readProgramWord(run: GuardToken[]): string | undefined {
  for (const token of run) {
    if (token.redirect || token.ambiguousFd) continue;
    if (leadingEnvAssignmentKey(token.text) !== null) continue;
    if (LEADING_SHELL_KEYWORDS.has(token.text)) continue;
    return token.text;
  }
  return undefined;
}

// The tokens from the program word onward — past leading keywords,
// assignments and redirect/fd operands — so a definition or a call is
// recognised even behind `if …; then`, `X=1`, or `2>/dev/null`.
function runFromProgramWord(run: GuardToken[]): GuardToken[] {
  let index = 0;
  while (index < run.length) {
    const token = run[index]!;
    if (
      token.redirect ||
      token.ambiguousFd ||
      leadingEnvAssignmentKey(token.text) !== null ||
      LEADING_SHELL_KEYWORDS.has(token.text)
    ) {
      index++;
      continue;
    }
    break;
  }
  return run.slice(index);
}

/** `f()` / `f ()` — the header of a function definition, if this is one. */
function readFunctionName(run: GuardToken[]): string | undefined {
  const body = runFromProgramWord(run);
  if (body.length === 0) return undefined;
  const first = body[0]!.text;
  if (first.endsWith('()') && first.length > 2) return first.slice(0, -2);
  if (body[1]?.text === '()') return first;
  return undefined;
}

// R6-5: a single `alias a=1 b=2` statement defines every pair, not just the
// first. Returns all of them.
function readAliasDefinitions(
  run: GuardToken[],
): Array<{ name: string; body: string }> {
  const body = runFromProgramWord(run);
  if (body.length === 0 || executableBaseName(body[0]!) !== 'alias') return [];
  const definitions: Array<{ name: string; body: string }> = [];
  for (const token of body.slice(1)) {
    const separator = token.text.indexOf('=');
    if (separator <= 0) continue;
    definitions.push({
      name: token.text.slice(0, separator),
      body: token.text.slice(separator + 1),
    });
  }
  return definitions;
}

function readDefinition(
  run: GuardToken[],
): { name: string; body: string } | undefined {
  const body = runFromProgramWord(run);
  if (body.length === 0) return undefined;
  // shell-quote yields `f()` (or `f` `()`), then the braced body tokens.
  const first = body[0]!.text;
  const name = first.endsWith('()')
    ? first.slice(0, -2)
    : body[1]?.text === '()'
      ? first
      : undefined;
  if (!name) return undefined;
  const bodyTokens = body
    .slice(first.endsWith('()') ? 1 : 2)
    .filter((token) => token.text !== '{' && token.text !== '}');
  if (bodyTokens.length === 0) return undefined;
  return { name, body: joinArgvTexts(bodyTokens) };
}

function analyzeRun(
  run: GuardToken[],
  platform: string = process.platform,
): RunAnalysis {
  if (platform === 'win32' && getShellConfiguration().shell !== 'bash') {
    run = splitFusedWindowsChdirs(run);
  }
  const state: PrefixState = { relocations: [], unresolved: false };
  let index = 0;
  let assignments = 0;
  while (index < run.length) {
    index = nextArgvIndex(run, index);
    const keyword = run[index]?.text;
    if (keyword === 'case') return { kind: 'undecidable' };
    if (keyword === undefined || !LEADING_SHELL_KEYWORDS.has(keyword)) break;
    index++;
    if (keyword === 'time') {
      while (run[index]?.text === '-p' || run[index]?.text === '--') index++;
    }
  }
  while (index < run.length) {
    index = nextArgvIndex(run, index);
    if (index >= run.length) break;
    if (state.armsLastpipe) return { kind: 'undecidable' };
    const token = run[index]!;
    if (leadingEnvAssignmentKey(token.text) !== null) {
      recordEnvAssignment(token, state);
      assignments++;
      index++;
      continue;
    }
    if (BRACE_EXPANSION_PATTERN.test(token.text)) {
      return { kind: 'undecidable' };
    }
    if (token.dynamic) {
      return { kind: 'dynamic-program', rest: run.slice(index), state };
    }
    const program = executableBaseName(token);
    // `command git …` and `builtin cd …` run the following word with the
    // function/alias lookup suppressed; neither changes what executes.
    if (program === 'command' || program === 'builtin') {
      index++;
      while (index < run.length && run[index]!.text.startsWith('-')) index++;
      continue;
    }
    if (EXPORT_BUILTINS.has(program)) {
      const operands = run.slice(index + 1);
      for (const operand of operands) recordEnvAssignment(operand, state);
      return { kind: 'export', state, operands };
    }
    if (
      platform === 'win32' &&
      getShellConfiguration().shell !== 'bash' &&
      (program === 'path' || program === 'doskey')
    ) {
      // cmd.exe builtins that change how every later chained command
      // resolves: `path` rewrites the executable search path (so which
      // `git` runs is no longer provable) and `doskey` installs macros.
      state.unresolved = true;
      return { kind: 'export', state, operands: [] };
    }
    if (
      platform === 'win32' &&
      getShellConfiguration().shell !== 'bash' &&
      (program === 'set' || program === 'setx')
    ) {
      const operands = run.slice(index + 1);
      if (
        program === 'setx' ||
        getShellConfiguration().shell === 'powershell'
      ) {
        // setx writes the registry for FUTURE sessions, and PowerShell's
        // `set` is the Set-Variable alias: neither touches the process
        // environment the later `&&`-chained children execute under.
        // Recording a relocation would fabricate state the executed chain
        // never sees — and a phantom git-dir relocation switches off the
        // repository-discovery check real git falls back to — so these can
        // only ever add denials.
        state.unresolved = true;
        return { kind: 'export', state, operands: [] };
      }
      // cmd.exe `set VAR=value` mutates the environment every later
      // `&&`-chained command executes under, so it carries the same
      // semantics as a POSIX `export VAR=value`; route the assignment
      // through that machinery. Anything that is not a plain assignment
      // (bare `set`, `/p`/`/a`, dynamic operands) is undecidable and fails
      // closed.
      for (const operand of operands) {
        if (operand.dynamic || leadingEnvAssignmentKey(operand.text) === null) {
          state.unresolved = true;
          return { kind: 'export', state, operands: [] };
        }
        recordEnvAssignment(operand, state);
      }
      return { kind: 'export', state, operands };
    }
    if (program === 'set') {
      if (requestsAllExport(run, index + 1)) {
        return { kind: 'all-export', state };
      }
      if (disablesAllExport(run, index + 1)) {
        return { kind: 'all-export-off', state };
      }
    }
    // `shopt -s lastpipe` runs the last pipeline stage in the current shell
    // (job control is off in the daemon's non-interactive bash), so a `cd`
    // behind a pipe outlives it — the subshell scoping this guard relies on
    // no longer holds. The option can also arrive dynamically (`shopt -s
    // $opt`), so any shopt invocation is undecidable here.
    if (program === 'shopt') {
      return { kind: 'undecidable' };
    }
    if (program === 'env') {
      const scan = consumeEnvWrapper(run, index, state);
      if (scan.undecidable || state.armsLastpipe) {
        return { kind: 'undecidable' };
      }
      if (scan.payload !== undefined) {
        return {
          kind: 'payload',
          payload: scan.payload,
          state,
          propagatesCwd: false,
        };
      }
      index = scan.next;
      continue;
    }
    if (program === 'sudo') {
      index = consumeSudoWrapper(run, index, state).next;
      continue;
    }
    if (program === 'timeout') {
      index = consumeTimeoutWrapper(run, index);
      continue;
    }
    if (program === 'eval') {
      const payloadTokens = run.slice(index + 1);
      if (
        payloadTokens.some(
          (payloadToken) => payloadToken.dynamic || payloadToken.ambiguousFd,
        )
      ) {
        return { kind: 'undecidable' };
      }
      return {
        kind: 'payload',
        payload: joinTokenTexts(payloadTokens),
        state,
        // `eval` runs in the current shell, so a `cd` inside the payload
        // relocates subsequent commands in this run's scope.
        propagatesCwd: true,
      };
    }
    if (platform === 'win32' && WINDOWS_SHELL_PROGRAMS.has(program)) {
      // The payload belongs to a grammar this analysis does not model; the
      // undecidable arm fails closed on the documented reason.
      return { kind: 'undecidable' };
    }
    if (SHELL_WRAPPER_PROGRAMS.has(program)) {
      const scan = consumeShellWrapper(run, index);
      if (scan.kind === 'none') {
        return { kind: 'other', state, assignmentsOnly: false };
      }
      if (scan.kind === 'dynamic') return { kind: 'undecidable' };
      if (scan.armsLastpipe || state.armsLastpipe) {
        return { kind: 'undecidable' };
      }
      return {
        kind: 'payload',
        payload: scan.payload,
        state,
        propagatesCwd: false,
        // Only bash imports `export -f` functions, and only when it inherits
        // the environment carrying them — `env -i bash -c` wipes them first.
        importsExportedFunctions:
          program === 'bash' && !state.clearsEnvironment,
      };
    }
    if (program === 'nohup' || program === 'exec') {
      index++;
      continue;
    }
    if (program === 'git') {
      return { kind: 'git', tokens: run.slice(index), state };
    }
    if (
      program === 'cd' ||
      program === 'pushd' ||
      program === 'popd' ||
      (platform === 'win32' && program === 'chdir') ||
      (platform === 'win32' &&
        getShellConfiguration().shell === 'powershell' &&
        POWERSHELL_LOCATION_PROGRAMS.has(program))
    ) {
      const variant: 'cd' | 'popd' | 'pushd' =
        program === 'chdir' || program === 'set-location' || program === 'sl'
          ? 'cd'
          : program === 'push-location' || program === 'pushd'
            ? 'pushd'
            : program === 'pop-location' || program === 'popd'
              ? 'popd'
              : 'cd';
      const rest = run.slice(index + 1);
      // `Set-Location -Path X` names the directory through a flag; take the
      // flag's value instead of failing the run on the flag itself.
      const namedIndex = rest.findIndex(
        (token) => token.text === '-Path' || token.text === '-LiteralPath',
      );
      return {
        kind: 'cd',
        variant,
        target:
          namedIndex >= 0
            ? rest[namedIndex + 1]
            : findChdirTarget(rest, 0, variant, platform === 'win32'),
        // `cd -P` resolves each component through its symlinks before
        // applying `..`, which a lexical resolve cannot reproduce.
        physical: rest.some((token) => /^-[A-Za-z]*P/.test(token.text)),
      };
    }
    return { kind: 'other', state, assignmentsOnly: false };
  }
  return { kind: 'other', state, assignmentsOnly: assignments > 0 };
}

interface GitInvocation {
  readonly cwdTargets: GuardToken[];
  readonly gitDirTargets: GuardToken[];
  readonly workTreeTargets: GuardToken[];
  readonly subcommand?: string;
  readonly unresolved: boolean;
  readonly dangerousConfig: boolean;
  readonly hasDisqualifyingFlag: boolean;
}

function readGitInvocation(tokens: GuardToken[]): GitInvocation {
  const cwdTargets: GuardToken[] = [];
  const gitDirTargets: GuardToken[] = [];
  const workTreeTargets: GuardToken[] = [];
  let subcommand: string | undefined;
  let unresolved = false;
  let dangerousConfig = false;

  const recordConfigAssignment = (value: string): void => {
    const separator = value.indexOf('=');
    const key = (
      separator >= 0 ? value.slice(0, separator) : value
    ).toLowerCase();
    const assignment = separator >= 0 ? value.slice(separator + 1) : '';
    if (
      GIT_COMMAND_CONFIG_KEY_PATTERNS.some((pattern) => pattern.test(key)) ||
      assignment.trimStart().startsWith('!')
    ) {
      dangerousConfig = true;
    }
  };
  const pushRelocation = (
    kind: 'cwd' | 'git-dir' | 'work-tree',
    value: GuardToken | undefined,
    emptyIsNoop: boolean,
  ): boolean => {
    if (value === undefined) {
      unresolved = true;
      return false;
    }
    if (value.text === '' && !value.dynamic) {
      if (emptyIsNoop) return true;
      unresolved = true;
      return false;
    }
    if (isDynamicPathValue(value)) {
      unresolved = true;
      return true;
    }
    if (kind === 'cwd') cwdTargets.push(value);
    else if (kind === 'git-dir') gitDirTargets.push(value);
    else workTreeTargets.push(value);
    return true;
  };

  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.redirect || token.ambiguousFd) {
      // A redirection operand among the args (`git 2>/dev/null -C <p> …`) is
      // not part of argv and must not terminate option parsing.
      index++;
      continue;
    }
    if (token.dynamic || BRACE_EXPANSION_PATTERN.test(token.text)) {
      unresolved = true;
      index++;
      continue;
    }
    if (token.text === '-C') {
      // Git treats an empty `-C` value as a no-op chdir.
      if (!pushRelocation('cwd', tokens[index + 1], true)) break;
      index += 2;
      continue;
    }
    if (token.text === '--git-dir' || token.text === '--work-tree') {
      const kind = token.text === '--git-dir' ? 'git-dir' : 'work-tree';
      if (!pushRelocation(kind, tokens[index + 1], false)) break;
      index += 2;
      continue;
    }
    if (token.text.length > 2 && token.text.startsWith('-C')) {
      if (
        !pushRelocation(
          'cwd',
          { text: token.text.slice(2), dynamic: false },
          false,
        )
      ) {
        break;
      }
      index++;
      continue;
    }
    if (
      token.text.startsWith('--git-dir=') ||
      token.text.startsWith('--work-tree=')
    ) {
      const kind = token.text.startsWith('--git-dir=')
        ? 'git-dir'
        : 'work-tree';
      const value = token.text.slice(token.text.indexOf('=') + 1);
      if (!pushRelocation(kind, { text: value, dynamic: false }, false)) {
        break;
      }
      index++;
      continue;
    }
    if (token.text === '-c' || token.text === '--config-env') {
      const value = tokens[index + 1];
      if (value === undefined) break;
      if (value.dynamic) dangerousConfig = true;
      else recordConfigAssignment(value.text);
      index += 2;
      continue;
    }
    if (token.text.startsWith('--config-env=')) {
      recordConfigAssignment(token.text.slice('--config-env='.length));
      index++;
      continue;
    }
    if (
      token.text.length > 2 &&
      token.text.startsWith('-c') &&
      !token.text.startsWith('--')
    ) {
      recordConfigAssignment(token.text.slice(2));
      index++;
      continue;
    }
    if (GIT_GLOBAL_OPTIONS_WITH_VALUES.has(token.text)) {
      if (tokens[index + 1] === undefined) break;
      index += 2;
      continue;
    }
    if (token.text.startsWith('-')) {
      index++;
      continue;
    }
    subcommand = token.text;
    break;
  }

  const hasDisqualifyingFlag = tokens.some((token) => {
    const separator = token.text.indexOf('=');
    const flag = separator >= 0 ? token.text.slice(0, separator) : token.text;
    return RELOCATED_READ_ONLY_DISQUALIFYING_FLAGS.has(flag);
  });
  return {
    cwdTargets,
    gitDirTargets,
    workTreeTargets,
    subcommand,
    unresolved,
    dangerousConfig,
    hasDisqualifyingFlag,
  };
}

/**
 * Resolve a `--git-dir`/`GIT_DIR` target to the repository git operates on,
 * following git's own indirections: a `.git` gitfile redirect (`gitdir:`
 * line) and per-worktree administrative directories (their `gitdir` file
 * points at the linked worktree checkout). Canonicalization happens BEFORE
 * any basename handling so a symlink named `.git` resolves to its real
 * target. Throws when an indirection cannot be resolved.
 */
async function resolveGitDirRepository(
  canonicalGitDir: string,
): Promise<string> {
  let current = canonicalGitDir;
  for (let depth = 0; depth < 3; depth++) {
    const stats = await stat(current);
    if (stats.isFile()) {
      const [firstLine] = (await readFile(current, 'utf8')).split(/\r?\n/);
      const match = /^gitdir:\s*(.+)$/.exec(firstLine ?? '');
      if (!match) throw new Error('unrecognized gitfile');
      current = path.resolve(path.dirname(current), match[1]!.trim());
      continue;
    }
    if (path.basename(current) === '.git') {
      return path.dirname(current);
    }
    if (/[/\\]\.git[/\\]worktrees[/\\][^/\\]+$/.test(current)) {
      const worktreeGitPointer = (
        await readFile(path.join(current, 'gitdir'), 'utf8')
      ).trim();
      if (!worktreeGitPointer) throw new Error('empty worktree gitdir file');
      return path.dirname(path.resolve(current, worktreeGitPointer));
    }
    return current;
  }
  throw new Error('gitdir indirection too deep');
}

/**
 * Resolve a directory change the way `chdir(2)` does — following each
 * component's symlinks before applying the next one. `git -C` and `cd -P` use
 * it, so `-C <symlink>/..` lands in the parent of the symlink's real target,
 * while a lexical `path.resolve` would collapse it back to the starting
 * directory. Bash's default `cd` is logical and keeps the lexical behavior.
 */
async function resolvePhysicalPath(
  base: string,
  target: string,
): Promise<string> {
  // Splitting an absolute Windows path includes the drive as a segment
  // (`C:`), which `path.join` would glue back onto the root as `C:\C:`;
  // walk only the part past the root instead.
  const parsed = path.parse(target);
  const absolute = path.isAbsolute(target);
  let current = absolute ? parsed.root : base;
  const walkable = absolute ? target.slice(parsed.root.length) : target;
  const separators = path.sep === '\\' ? /[\\/]+/ : /\/+/;
  for (const segment of walkable.split(separators)) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      current = path.dirname(await realpathNearestExistingAsync(current));
      continue;
    }
    current = await realpathNearestExistingAsync(path.join(current, segment));
  }
  return current;
}

/**
 * Git discovers its repository by walking up from the working directory, so a
 * directory that is itself inside the boundary can still hand git an outside
 * repository through a `.git` gitfile (`gitdir: <outside>/.git`). Resolve the
 * first `.git` between the target and the boundary the same way `--git-dir`
 * targets are resolved — which keeps a linked worktree working, because its
 * own gitfile resolves back to that worktree's checkout. Returns undefined
 * when nothing is discovered inside the boundary; throws when an indirection
 * cannot be read.
 */
async function resolveDiscoveredRepository(
  startDirectory: string,
  boundary: string,
): Promise<string | undefined> {
  let current = startDirectory;
  for (let depth = 0; depth < 64; depth++) {
    const candidate = path.join(current, '.git');
    let exists = true;
    try {
      await stat(candidate);
    } catch {
      exists = false;
    }
    if (exists) {
      return resolveGitDirRepository(
        await realpathNearestExistingAsync(candidate),
      );
    }
    if (current === boundary) return undefined;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

interface GuardEvaluationContext {
  readonly canonicalEffectiveCwd: string;
  readonly ambientRelocations: readonly GitEnvRelocation[];
  readonly ambientUnresolved: boolean;
}

async function evaluateGitInvocation(
  invocation: GitInvocation,
  state: PrefixState,
  basisCwd: string | undefined,
  entryCwd: string | undefined,
  context: GuardEvaluationContext,
): Promise<GuardDenial | undefined> {
  // Command-executing `-c` config and unresolvable relocations are checked
  // BEFORE the read-only allowance: `git status` still runs the target
  // repository's core.fsmonitor, so a read-only subcommand does not make an
  // undecidable invocation safe.
  if (
    invocation.unresolved ||
    invocation.dangerousConfig ||
    state.unresolved ||
    context.ambientUnresolved
  ) {
    return denyDynamicRelocation();
  }
  if (
    RELOCATED_READ_ONLY_GIT_SUBCOMMANDS.has(invocation.subcommand ?? '') &&
    !invocation.hasDisqualifyingFlag
  ) {
    return undefined;
  }

  const cwdRelocations: GitEnvRelocation[] = [];
  const repositoryRelocations: GitEnvRelocation[] = [];
  for (const relocation of [
    ...context.ambientRelocations,
    ...state.relocations,
  ]) {
    if (relocation.kind === 'cwd') cwdRelocations.push(relocation);
    else repositoryRelocations.push(relocation);
  }
  for (const target of invocation.cwdTargets) {
    cwdRelocations.push({ target: target.text, kind: 'cwd' });
  }
  for (const target of invocation.gitDirTargets) {
    repositoryRelocations.push({ target: target.text, kind: 'git-dir' });
  }
  for (const target of invocation.workTreeTargets) {
    repositoryRelocations.push({ target: target.text, kind: 'work-tree' });
  }

  // Ambient relocations recorded here are git-level relocations from an
  // enclosing wrapper (e.g. `GIT_DIR=… sh -c '…'`); they make the payload
  // invocation relocated even when the payload itself carries no flags.
  const relocated =
    basisCwd === undefined ||
    basisCwd !== entryCwd ||
    cwdRelocations.length > 0 ||
    repositoryRelocations.length > 0;
  if (!relocated) {
    // Even with no relocation git still discovers its repository by walking
    // up from here, and a planted `.git` gitfile can point that walk outside.
    // A session bound to a subdirectory of a repository is unaffected: its
    // `.git` lives above the boundary and the walk stops at the boundary.
    return basisCwd === undefined
      ? undefined
      : denyOutsideDiscoveredRepository(basisCwd, context);
  }

  // `-C`, `env -C` and `sudo -D` all reach the kernel as a chdir, so each
  // component resolves through its symlinks before the next one applies.
  let gitCwd = basisCwd;
  for (const relocation of cwdRelocations) {
    if (gitCwd === undefined && !path.isAbsolute(relocation.target)) break;
    gitCwd = await resolvePhysicalPath(gitCwd ?? '', relocation.target);
  }
  if (gitCwd === undefined) {
    return denyDynamicRelocation();
  }

  // Git applies `-C` during option parsing and resolves relative
  // `--git-dir`/`--work-tree` against the post-`-C` cwd, so every relative
  // target resolves against the final cwd regardless of argv order.
  const checkedTargets: Array<{
    target: string;
    kind: 'cwd' | 'git-dir' | 'work-tree';
  }> = [];
  for (const relocation of repositoryRelocations) {
    checkedTargets.push({
      target: path.isAbsolute(relocation.target)
        ? relocation.target
        : path.resolve(gitCwd, relocation.target),
      kind: relocation.kind,
    });
  }
  if (
    basisCwd === undefined ||
    basisCwd !== entryCwd ||
    cwdRelocations.length > 0
  ) {
    checkedTargets.push({ target: gitCwd, kind: 'cwd' });
  }

  for (const { target, kind } of checkedTargets) {
    const canonicalTarget = await realpathNearestExistingAsync(target);
    let repositoryTarget: string;
    if (kind === 'git-dir') {
      try {
        repositoryTarget = await resolveGitDirRepository(canonicalTarget);
      } catch {
        // Missing or unreadable indirection: containment cannot be proven
        // before execution.
        return denyTarget(UNRESOLVED_TARGET_DENIAL_PREFIX, canonicalTarget);
      }
    } else {
      try {
        // A target that does not fully exist at decision time may still be
        // created as an outward symlink before git runs.
        await realpath(canonicalTarget);
        repositoryTarget = canonicalTarget;
      } catch {
        return denyTarget(UNRESOLVED_TARGET_DENIAL_PREFIX, canonicalTarget);
      }
    }
    repositoryTarget = await realpathNearestExistingAsync(repositoryTarget);
    if (!isWithinRoot(repositoryTarget, context.canonicalEffectiveCwd)) {
      return denyTarget(OUTSIDE_TARGET_DENIAL_PREFIX, repositoryTarget);
    }
  }
  // Unless a `--git-dir`/`GIT_DIR` names the repository outright, git finds it
  // by walking up from its working directory — which can hand it a repository
  // outside the boundary even when the directory itself is inside.
  if (
    repositoryRelocations.every((relocation) => relocation.kind !== 'git-dir')
  ) {
    const denial = await denyOutsideDiscoveredRepository(gitCwd, context);
    if (denial) return denial;
  }
  return undefined;
}

async function denyOutsideDiscoveredRepository(
  startDirectory: string,
  context: GuardEvaluationContext,
): Promise<GuardDenial | undefined> {
  const canonicalStart = await realpathNearestExistingAsync(startDirectory);
  let discovered: string | undefined;
  try {
    discovered = await resolveDiscoveredRepository(
      canonicalStart,
      context.canonicalEffectiveCwd,
    );
  } catch {
    return denyTarget(UNRESOLVED_TARGET_DENIAL_PREFIX, canonicalStart);
  }
  if (discovered === undefined) return undefined;
  const canonicalDiscovered = await realpathNearestExistingAsync(discovered);
  if (!isWithinRoot(canonicalDiscovered, context.canonicalEffectiveCwd)) {
    return denyTarget(OUTSIDE_TARGET_DENIAL_PREFIX, canonicalDiscovered);
  }
  return undefined;
}

/**
 * Extract the bodies of `$(…)` and backtick command substitutions from one
 * segment. They execute before the command they are embedded in, so a
 * relocated mutation hidden inside one (`echo $(git -C <outside> reset
 * --hard)`) has to be analysed rather than folded into an opaque token.
 * Returns null when a substitution is left unterminated.
 */
// `$'…'` is ANSI-C quoting: unlike a plain single-quoted string, a backslash
// escapes inside it, so `$'a\'b'` does not end at the middle quote. Treating
// it as a plain quote leaves the scanner one quote out of phase and a later
// `$(…)` invisible. Returns the index just past the closing quote.
function skipAnsiCQuote(segment: string, start: number): number {
  let index = start + 2;
  while (index < segment.length && segment[index] !== "'") {
    if (segment[index] === '\\') index++;
    index++;
  }
  return index + 1;
}

function extractCommandSubstitutions(segment: string): string[] | null {
  const bodies: string[] = [];
  let single = false;
  let double = false;
  let index = 0;
  while (index < segment.length) {
    const character = segment[index]!;
    if (!single && character === '\\' && index + 1 < segment.length) {
      index += 2;
      continue;
    }
    if (!single && !double && character === '$' && segment[index + 1] === "'") {
      index = skipAnsiCQuote(segment, index);
      continue;
    }
    if (!single && character === '$' && segment[index + 1] === '(') {
      // `$((…))` is arithmetic, not a command. Stepping over the opening
      // punctuation keeps any real substitution nested inside it visible.
      if (segment[index + 2] === '(') {
        index += 3;
        continue;
      }
      const end = findSubstitutionEnd(segment, index + 2);
      if (end === -1) return null;
      bodies.push(segment.slice(index + 2, end));
      index = end + 1;
      continue;
    }
    if (!single && character === '`') {
      let end = index + 1;
      while (end < segment.length && segment[end] !== '`') {
        if (segment[end] === '\\') end++;
        end++;
      }
      if (end >= segment.length) return null;
      bodies.push(segment.slice(index + 1, end));
      index = end + 1;
      continue;
    }
    if (character === "'" && !double) single = !single;
    else if (character === '"' && !single) double = !double;
    index++;
  }
  return bodies;
}

/** Index of the `)` closing a `$(` body opened at `start`, or -1. */
function findSubstitutionEnd(segment: string, start: number): number {
  let single = false;
  let double = false;
  let depth = 0;
  for (let index = start; index < segment.length; index++) {
    const character = segment[index]!;
    if (!single && character === '\\') {
      index++;
      continue;
    }
    if (!single && !double && character === '$' && segment[index + 1] === "'") {
      index = skipAnsiCQuote(segment, index) - 1;
      continue;
    }
    if (character === "'" && !double) {
      single = !single;
      continue;
    }
    if (character === '"' && !single) {
      double = !double;
      continue;
    }
    if (single || double) continue;
    if (character === '(') depth++;
    else if (character === ')') {
      if (depth === 0) return index;
      depth--;
    }
  }
  return -1;
}

/**
 * A run whose program word the daemon does not recognize can still run git:
 * `nice git reset --hard`, `xargs git …`, `find -exec git …`. The static scan
 * cannot prove what it executes, so deny whenever the run mentions git and the
 * repository it would act on is not provably the session's own — either
 * because a relocation is in play or because the shell has been moved out of
 * the boundary by an earlier `cd`.
 */
async function evaluateUnrecognizedRun(
  run: GuardToken[],
  state: PrefixState,
  basisCwd: string | undefined,
  context: GuardEvaluationContext,
  relink?: RelinkState,
): Promise<GuardDenial | undefined> {
  if (!run.some((token) => GIT_WORD_PATTERN.test(token.text))) return undefined;
  // A relinked `.git` redirects discovery for whatever git this run executes,
  // exactly as it would for a recognized one.
  if (relink?.gitDir) {
    return { allowed: false, reason: UNRECOGNIZED_PROGRAM_DENIAL };
  }
  // `nice git -c alias.pwn='!…' pwn`: the wrapper hides the invocation from
  // the git analysis, but the config it carries executes just the same.
  const gitIndex = run.findIndex(
    (token) => executableBaseName(token) === 'git',
  );
  if (gitIndex >= 0 && readGitInvocation(run.slice(gitIndex)).dangerousConfig) {
    return { allowed: false, reason: UNRECOGNIZED_PROGRAM_DENIAL };
  }
  // `grep -C 5 git CHANGELOG.md` carries a `-C` that has nothing to do with
  // git, so the program's own flag vocabulary decides whether it is a marker.
  const ownsCFlag =
    run.length > 0 && PROGRAMS_WITH_OWN_C_FLAG.has(executableBaseName(run[0]!));
  if (
    (!ownsCFlag && hasGitRelocationMarker(run)) ||
    run.some((token) =>
      (ownsCFlag
        ? TEXT_RELOCATION_MARKER_WITHOUT_C_PATTERN
        : TEXT_RELOCATION_MARKER_PATTERN
      ).test(token.text),
    ) ||
    state.relocations.length > 0 ||
    state.unresolved ||
    context.ambientRelocations.length > 0 ||
    context.ambientUnresolved
  ) {
    return { allowed: false, reason: UNRECOGNIZED_PROGRAM_DENIAL };
  }
  if (basisCwd === undefined) {
    return { allowed: false, reason: UNRECOGNIZED_PROGRAM_DENIAL };
  }
  const canonicalBasis = await realpathNearestExistingAsync(basisCwd);
  if (!isWithinRoot(canonicalBasis, context.canonicalEffectiveCwd)) {
    return denyTarget(OUTSIDE_TARGET_DENIAL_PREFIX, canonicalBasis);
  }
  // Same discovery rule as a recognized git run: being in an in-boundary
  // directory says nothing about which repository git finds from it.
  return denyOutsideDiscoveredRepository(canonicalBasis, context);
}

/**
 * State that outlives the scope it was created in. A relink performed inside
 * `sh -c '…'` still changes the real filesystem, and a relink performed in
 * the parent still misleads a nested run — so this is shared by reference in
 * both directions rather than merged after the fact.
 */
interface RelinkState {
  readonly targets: string[];
  gitDir: boolean;
}

interface EvaluationScope {
  readonly relink: RelinkState;
  // Shell variables the nested command can see: `eval` and subshells inherit
  // them, a `sh -c` subprocess does not.
  readonly locals?: Map<string, GuardToken>;
  // Names carrying the export attribute, shared with `eval` for the same
  // reason its locals are.
  readonly exportedNames?: Set<string>;
  // `set -a` state from the enclosing shell — a body run in the current shell
  // (`eval`, alias, function) inherits it, so a plain assignment there is
  // exported just as the real shell would.
  readonly allExport?: boolean;
  // Alias/function bodies and their Git-shaped names, shared with a
  // same-shell body so `outer() { inner; }` can see `inner`.
  readonly definedBodies?: Map<string, { body: string; alias: boolean }>;
  readonly gitShapedNames?: Set<string>;
  // Names carried by `export -f`, which a child shell (`bash -c`) imports.
  readonly exportedFunctions?: Set<string>;
}

/**
 * The top-level separators `splitCommands` cut on, in order — mirroring its
 * quote and substitution rules. `separators[i]` follows segment `i`. Both
 * sides of a `|` run in subshells, so a `cd` there must not move the shell.
 */
/**
 * A heredoc body is stdin data delivered to the command, not shell commands,
 * yet `splitCommands` has no heredoc state and would parse each body line as
 * its own segment — letting a body `cd` launder the tracked directory. Strip
 * `<<[-]WORD … WORD` bodies before splitting.
 *
 * The delimiter's quoting decides what bash does with the body. A quoted
 * delimiter (`<<'EOF'`, `<<"EOF"`) keeps the body literal, so stripping
 * hides only inert text from the later stages. With an UNQUOTED delimiter
 * bash joins backslash-newline pairs and then expands the body at read time:
 * `$(…)`, backticks and `$((…))` run commands right there, and
 * `${GIT_DIR=…}` / `:=` assign in the shell reading the body — which for a
 * builtin receiver such as `read` is the current shell, so the value
 * outlives the command and a later `export GIT_DIR` (or a stuck export
 * attribute) arms a following mutating Git command with a repository this
 * guard never saw. Those shapes fail closed instead of being stripped.
 * Quoting says nothing about the RECEIVER: fed to a shell or interpreter
 * (`bash <<'EOF'`) even a literal body executes there, a gap predating this
 * helper and tracked separately.
 *
 * Bodies are consumed in opening order. A body that never reaches its
 * delimiter runs to the end of the text, exactly what bash feeds to the
 * receiver after its end-of-file warning.
 */
type HeredocStrip =
  | { readonly kind: 'ok'; readonly text: string }
  | { readonly kind: 'expanding' | 'unresolved' };

interface HeredocMarker {
  readonly delimiter: string;
  readonly quoted: boolean;
  readonly stripTabs: boolean;
  readonly startIndex: number;
  readonly endIndex: number;
  // Program word feeding the heredoc; when it executes stdin the body is
  // code, not data, and must stay visible even if the delimiter is quoted.
  readonly receiver?: string;
}

interface HeredocScanState {
  single: boolean;
  double: boolean;
  backtick: boolean;
  ansiC: boolean;
  substitution: number;
  arithmeticDepth: number;
  legacyArithmeticDepth: number;
  readonly quoteStack: Array<[boolean, boolean]>;
  readonly backtickQuoteStack: Array<[boolean, boolean]>;
  // Markers discovered inside an arithmetic-nested substitution, rebased
  // onto the full line; drained by findHeredocMarkers before it returns.
  pendingMarkers?: HeredocMarker[];
}

function createHeredocScanState(): HeredocScanState {
  return {
    single: false,
    double: false,
    backtick: false,
    ansiC: false,
    substitution: 0,
    arithmeticDepth: 0,
    legacyArithmeticDepth: 0,
    quoteStack: [],
    backtickQuoteStack: [],
    pendingMarkers: [],
  };
}

function skipParenthesizedArithmetic(
  line: string,
  start: number,
  state: HeredocScanState,
): number {
  let depth = state.arithmeticDepth;
  let cursor = line[start] === '$' ? start + 1 : start;
  while (cursor < line.length) {
    const inner = line[cursor]!;
    if (inner === '\\') {
      cursor += 2;
      continue;
    }
    // A command substitution inside arithmetic (`$(( $(cat <<EOF) ))`)
    // carries its own heredoc; its parens are not arithmetic nesting.
    // Descend into the `$(…)` body with the normal scanner so a marker
    // inside it is still registered, then resume arithmetic counting.
    if (inner === '$' && line[cursor + 1] === '(' && line[cursor + 2] !== '(') {
      const end = findSubstitutionEnd(line, cursor + 2);
      if (end === -1) {
        // Unbalanced on this line: the substitution continues past it.
        // Leave the depth unchanged and let the caller fail closed.
        state.arithmeticDepth = depth;
        return line.length;
      }
      const body = line.slice(cursor + 2, end);
      // Take the queue out before descending so the nested call cannot
      // drain and rebase markers that belong to an earlier substitution.
      const inherited = state.pendingMarkers?.splice(0) ?? [];
      const nested = findHeredocMarkers(body, state);
      if (nested === null) {
        state.pendingMarkers?.push(...inherited);
        state.arithmeticDepth = depth;
        return line.length;
      }
      // Markers found inside the substitution are relative to the body;
      // rebase them onto the full line and register them.
      for (const marker of nested) {
        state.pendingMarkers?.push({
          ...marker,
          startIndex: marker.startIndex + cursor + 2,
          endIndex: marker.endIndex + cursor + 2,
        });
      }
      state.pendingMarkers?.push(...inherited);
      cursor = end + 1;
      continue;
    }
    if (inner === '(') depth++;
    else if (inner === ')') {
      depth--;
      if (depth === 0) break;
    }
    cursor++;
  }
  state.arithmeticDepth = depth;
  return cursor;
}

function skipLegacyArithmetic(
  line: string,
  start: number,
  state: HeredocScanState,
): number {
  let depth = state.legacyArithmeticDepth || 1;
  let cursor = state.legacyArithmeticDepth ? start : start + 2;
  while (cursor < line.length) {
    if (line[cursor] === '\\') {
      cursor += 2;
      continue;
    }
    // A command substitution inside `$[ … ]` carries its own heredoc; its
    // brackets are not arithmetic nesting. Descend so a marker inside is
    // registered, mirroring the parenthesized-arithmetic path.
    if (line[cursor] === '$' && line[cursor + 1] === '(') {
      const end = findSubstitutionEnd(line, cursor + 2);
      if (end === -1) {
        state.legacyArithmeticDepth = depth;
        return line.length;
      }
      const body = line.slice(cursor + 2, end);
      const inherited = state.pendingMarkers?.splice(0) ?? [];
      const nested = findHeredocMarkers(body, state);
      if (nested === null) {
        state.pendingMarkers?.push(...inherited);
        state.legacyArithmeticDepth = depth;
        return line.length;
      }
      for (const marker of nested) {
        state.pendingMarkers?.push({
          ...marker,
          startIndex: marker.startIndex + cursor + 2,
          endIndex: marker.endIndex + cursor + 2,
        });
      }
      state.pendingMarkers?.push(...inherited);
      cursor = end + 1;
      continue;
    }
    if (line[cursor] === '[') depth++;
    else if (line[cursor] === ']' && --depth === 0) break;
    cursor++;
  }
  state.legacyArithmeticDepth = depth;
  return cursor;
}

// `<<` inside a subscripted assignment `arr[expr]=v` is a shift operator, not
// a heredoc marker. Return the index of the subscript's closing `]`, or -1 if
// the word is not such an assignment.
function subscriptAssignmentClose(line: string, start: number): number {
  const assignment = /^([A-Za-z_][A-Za-z0-9_]*)\[/.exec(line.slice(start));
  if (!assignment) return -1;
  let depth = 1;
  let cursor = start + assignment[0].length;
  for (; cursor < line.length; cursor++) {
    if (line[cursor] === '\\') {
      cursor++;
      continue;
    }
    if (line[cursor] === '[') depth++;
    else if (line[cursor] === ']' && --depth === 0) break;
  }
  if (depth !== 0) return -1;
  return /^\+?=/.test(line.slice(cursor + 1)) ? cursor : -1;
}

// A shell or interpreter reading a heredoc runs the body as a script, so the
// delimiter's quoting cannot make it inert. The daemon's POSIX text model
// does not follow into that child, so the body must stay visible to the later
// stages instead of being stripped as data.
const STDIN_EXECUTING_PROGRAMS = new Set([
  'bash',
  'sh',
  'dash',
  'zsh',
  'ksh',
  'ash',
  'python',
  'python2',
  'python3',
  'node',
  'perl',
  'ruby',
]);

// The program word feeding a heredoc marker: the first word of the command
// segment the marker belongs to, skipping leading keywords, assignments and
// redirect operands. Returns undefined when it cannot be read statically.
function heredocReceiver(
  line: string,
  markerIndex: number,
): string | undefined {
  let start = 0;
  for (let i = markerIndex - 1; i >= 0; i--) {
    const ch = line[i]!;
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '(') {
      start = i + 1;
      break;
    }
  }
  const segment = line.slice(start, markerIndex);
  const tokens = tokenizeSegment(segment, 0);
  if (!tokens) return undefined;
  const run = tokens.runs[0];
  if (!run) return undefined;
  const program = runFromProgramWord(run.tokens)[0];
  return program ? executableBaseName(program) : undefined;
}

function parseHeredocDelimiter(
  line: string,
  start: number,
): {
  readonly delimiter: string;
  readonly quoted: boolean;
  readonly nextIndex: number;
} | null {
  let delimiter = '';
  let quoted = false;
  let single = false;
  let double = false;
  let cursor = start;
  while (cursor < line.length) {
    const character = line[cursor]!;
    if (!single && !double) {
      // An arithmetic expansion in the delimiter word (`<<$((1+2))`) is
      // literal text — bash does not expand the delimiter — but its parens
      // must not terminate the word early. Step over the whole `$((…))`.
      if (
        character === '$' &&
        line[cursor + 1] === '(' &&
        line[cursor + 2] === '('
      ) {
        let depth = 0;
        let end = cursor + 1;
        while (end < line.length) {
          if (line[end] === '\\') {
            end += 2;
            continue;
          }
          if (line[end] === '(') depth++;
          else if (line[end] === ')') {
            depth--;
            if (depth === 0) break;
          }
          end++;
        }
        if (depth !== 0) return null;
        delimiter += line.slice(cursor, end + 1);
        cursor = end + 1;
        continue;
      }
      // `${…}` and `$(…)` in the delimiter word are one token (bash does
      // not expand the delimiter, but the construct's spaces/parens must
      // not terminate the word early). Fail closed when unbalanced.
      if (character === '$' && line[cursor + 1] === '{') {
        const end = matchingBrace(line, cursor + 2);
        if (end === -1) return null;
        delimiter += line.slice(cursor, end + 1);
        cursor = end + 1;
        continue;
      }
      if (
        character === '$' &&
        line[cursor + 1] === '(' &&
        line[cursor + 2] !== '('
      ) {
        const end = findSubstitutionEnd(line, cursor + 2);
        if (end === -1) return null;
        delimiter += line.slice(cursor, end + 1);
        cursor = end + 1;
        continue;
      }
      if (' \t;&|<>()'.includes(character)) break;
      if (character === '$' && line[cursor + 1] === "'") {
        const end = skipAnsiCQuote(line, cursor);
        if (end > line.length) return null;
        const body = line.slice(cursor + 2, end - 1);
        const bytes: number[] = [];
        for (let index = 0; index < body.length; ) {
          const escape = decodeAnsiCEscape(body, index);
          if (escape) {
            if (escape.bytes.includes(0)) break;
            bytes.push(...escape.bytes);
            index += escape.length;
          } else {
            const literal = String.fromCodePoint(body.codePointAt(index)!);
            bytes.push(...Buffer.from(literal));
            index += literal.length;
          }
        }
        delimiter += decodeAnsiCBytes(bytes);
        quoted = true;
        cursor = end;
        continue;
      }
      if (character === '$' && line[cursor + 1] === '"') {
        cursor++;
        continue;
      }
      if (character === '\\') {
        quoted = true;
        cursor++;
        if (cursor >= line.length) return null;
        delimiter += line[cursor]!;
        cursor++;
        continue;
      }
      if (character === "'") {
        quoted = true;
        single = true;
        cursor++;
        continue;
      }
      if (character === '"') {
        quoted = true;
        double = true;
        cursor++;
        continue;
      }
      delimiter += character;
      cursor++;
      continue;
    }
    if (single) {
      if (character === "'") single = false;
      else delimiter += character;
      cursor++;
      continue;
    }
    if (character === '"') {
      double = false;
      cursor++;
      continue;
    }
    if (
      character === '\\' &&
      ['$', '`', '"', '\\'].includes(line[cursor + 1] ?? '')
    ) {
      delimiter += line[cursor + 1]!;
      cursor += 2;
      continue;
    }
    delimiter += character;
    cursor++;
  }
  if (
    single ||
    double ||
    (delimiter === '' && !quoted) ||
    /[\uD800-\uDFFF]/u.test(delimiter) ||
    /[\uD800-\uDFFF]/u.test(line.slice(start, cursor))
  ) {
    return null;
  }
  return { delimiter, quoted, nextIndex: cursor };
}

/**
 * Finds every real `<<[-]WORD` marker on a line. The scanner
 * carries shell quote state across lines and skips arithmetic, herestrings,
 * comments and quoted text. Backtick payloads are left to their recursive
 * evaluation, where a closing backtick cannot become part of the delimiter.
 */
function findHeredocMarkers(
  line: string,
  state: HeredocScanState,
): HeredocMarker[] | null {
  // Whether a `#` here would open a comment: only at a word boundary.
  let wordStart = true;
  const found: HeredocMarker[] = [];
  for (let index = 0; index < line.length; index++) {
    const character = line[index]!;
    const next = line[index + 1];
    if (state.arithmeticDepth > 0) {
      index = skipParenthesizedArithmetic(line, index, state);
      wordStart = false;
      continue;
    }
    if (state.legacyArithmeticDepth) {
      index = skipLegacyArithmetic(line, index, state);
      wordStart = false;
      continue;
    }
    if (state.ansiC) {
      if (character === '\\' && index + 1 < line.length) index++;
      else if (character === "'") state.ansiC = false;
      wordStart = false;
      continue;
    }
    if (!state.single && character === '\\') {
      if (index + 1 === line.length) return found.length > 0 ? null : found;
      index++;
      wordStart = false;
      continue;
    }
    if (!state.single && !state.double && character === '$' && next === "'") {
      state.ansiC = true;
      index++;
      wordStart = false;
      continue;
    }
    if (!state.single && character === '`') {
      if (state.backtick) {
        // Inside a backtick payload a single quote is literal data
        // (`echo '` runs echo with a quote argument); only the closing
        // backtick ends the payload. Treating it as a quote opener left
        // the scanner "inside a quote" past the closing backtick, hiding
        // the line's real heredoc marker.
        if (!state.single && !state.double) {
          const enclosing = state.backtickQuoteStack.pop();
          state.single = enclosing?.[0] ?? false;
          state.double = enclosing?.[1] ?? false;
          state.backtick = false;
        }
      } else {
        state.backtickQuoteStack.push([state.single, state.double]);
        state.single = false;
        state.double = false;
        state.backtick = true;
      }
      wordStart = false;
      continue;
    }
    if (!state.single && !state.double && character === '$' && next === '{') {
      const end = matchingBrace(line, index + 2);
      if (end === -1) return null;
      index = end;
      wordStart = false;
      continue;
    }
    if (!state.single && !state.double && character === '$' && next === '[') {
      index = skipLegacyArithmetic(line, index, state);
      wordStart = false;
      continue;
    }
    if (!state.single && !state.double && character === '(' && next === '(') {
      index = skipParenthesizedArithmetic(line, index, state);
      wordStart = false;
      continue;
    }
    if (!state.single && !state.double && wordStart) {
      const close = subscriptAssignmentClose(line, index);
      if (close !== -1) {
        index = close;
        wordStart = false;
        continue;
      }
    }
    if (!state.single && character === '$' && next === '(') {
      if (line[index + 2] === '(') {
        index = skipParenthesizedArithmetic(line, index, state);
        wordStart = false;
        continue;
      }
      state.quoteStack.push([state.single, state.double]);
      state.single = false;
      state.double = false;
      state.substitution++;
      index++;
      wordStart = true;
      continue;
    }
    if (
      state.substitution > 0 &&
      character === ')' &&
      !state.single &&
      !state.double
    ) {
      const enclosing = state.quoteStack.pop();
      state.single = enclosing?.[0] ?? false;
      state.double = enclosing?.[1] ?? false;
      state.substitution--;
      wordStart = false;
      continue;
    }
    if (character === "'" && !state.double && !state.backtick) {
      state.single = !state.single;
      wordStart = false;
      continue;
    }
    if (character === '"' && !state.single && !state.backtick) {
      state.double = !state.double;
      wordStart = false;
      continue;
    }
    if (
      !state.single &&
      !state.double &&
      !state.backtick &&
      state.arithmeticDepth === 0 &&
      state.legacyArithmeticDepth === 0 &&
      character === '#' &&
      wordStart
    ) {
      // Command substitutions have their own ordinary shell comments.
      if (state.pendingMarkers?.length)
        found.push(...state.pendingMarkers.splice(0));
      return found;
    }
    if (
      character === '<' &&
      next === '<' &&
      !state.single &&
      !state.double &&
      !state.backtick
    ) {
      // `<<<` is a herestring: the word after it is data, not a delimiter.
      if (line[index + 2] === '<') {
        index += 2;
        wordStart = false;
        continue;
      }
      let cursor = index + 2;
      let stripTabs = false;
      if (line[cursor] === '-') {
        stripTabs = true;
        cursor++;
      }
      while (line[cursor] === ' ' || line[cursor] === '\t') cursor++;
      const parsed = parseHeredocDelimiter(line, cursor);
      if (!parsed) return null;
      found.push({
        delimiter: parsed.delimiter,
        quoted: parsed.quoted,
        stripTabs,
        startIndex: index,
        endIndex: parsed.nextIndex,
        receiver: heredocReceiver(line, index),
      });
      index = parsed.nextIndex - 1;
      wordStart = false;
      continue;
    }
    wordStart =
      !state.single && !state.double && !state.backtick
        ? character === ' ' ||
          character === '\t' ||
          character === ';' ||
          character === '|' ||
          character === '&' ||
          character === '(' ||
          character === ')'
        : false;
  }
  if (state.pendingMarkers?.length)
    found.push(...state.pendingMarkers.splice(0));
  return found;
}

// bash joins a live backslash-newline pair in an unquoted body before
// expanding it, so `$\<LF>(cmd)` still runs `cmd`. Reproduce that join and
// keep every other backslash in place, so the expansion scan reads the same
// escape parity the shell would.
function joinContinuations(text: string): string {
  let result = '';
  let index = 0;
  while (index < text.length) {
    const character = text[index]!;
    if (character === '\\') {
      const next = text[index + 1];
      if (next === '\n') {
        index += 2;
        continue;
      }
      if (next === '$' || next === '`' || next === '\\') {
        result += text.slice(index, index + 2);
        index += 2;
        continue;
      }
    }
    result += character;
    index++;
  }
  return result;
}

// The `}` closing a `${…}`, pairing nested `${` openings. The word part can
// hold quotes (`${X:-"}"}`) and nested expansions; a quoted `}` is data, so
// track quote state and skip quoted spans instead of closing on them.
function matchingBrace(text: string, start: number): number {
  let depth = 1;
  let single = false;
  let double = false;
  for (let index = start; index < text.length; index++) {
    const character = text[index]!;
    if (!single && character === '\\') {
      index++;
      continue;
    }
    if (character === "'" && !double) {
      single = !single;
      continue;
    }
    if (character === '"' && !single) {
      double = !double;
      continue;
    }
    if (single || double) continue;
    if (character === '$' && text[index + 1] === '{') {
      depth++;
      index++;
      continue;
    }
    if (character === '}') {
      depth--;
      if (depth === 0) return index;
    }
  }
  return -1;
}

// True when a `${…}` form has a side effect the stripped text would hide
// from the tracked environment: `=` / `:=` assign in the shell reading the
// body (with a builtin receiver such as `read` that is the current shell,
// so the value persists and a later `export GIT_DIR` arms it), and `@P`
// re-expands the value as a prompt string, which runs the command
// substitutions inside it when promptvars is on.
function parameterExpansionMutates(inner: string): boolean {
  let cursor = 0;
  while (inner[cursor] === '!' || inner[cursor] === '#') cursor++;
  const name = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|.)/.exec(inner.slice(cursor));
  if (!name) return true;
  cursor += name[0].length;
  if (inner[cursor] === '[') {
    const close = inner.indexOf(']', cursor + 1);
    if (close === -1) return true;
    const subscript = inner.slice(cursor + 1, close);
    if (
      subscript !== '@' &&
      subscript !== '*' &&
      !isLiteralShellArithmetic(subscript)
    ) {
      return true;
    }
    cursor = close + 1;
  }
  const rest = inner.slice(cursor);
  if (rest.startsWith(':') && !/^:[-+=?]/.test(rest)) {
    return !isLiteralShellArithmetic(rest.slice(1));
  }
  return rest.startsWith('=') || rest.startsWith(':=') || rest.startsWith('@P');
}

// True when expanding this unquoted heredoc body can execute a command or
// mutate shell state. Plain `${name}` reads are value-only and stay
// allowed; `\$` is inert because bash leaves it a literal `$`.
function expansionCanExecute(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    const next = text[index + 1];
    if (character === '\\') {
      // A backslash in an expanding body quotes only `$`, backtick and `\`
      // (backslash-newline was joined by the caller); before anything else it
      // is literal and the next character is still read normally.
      if (next === '$' || next === '`' || next === '\\') index++;
      continue;
    }
    if (character === '`') return true;
    if (character !== '$') continue;
    if (next === '(' || next === '[') {
      const end = findLiteralArithmeticExpansionEnd(text, index);
      if (end === -1) return true;
      index = end;
      continue;
    }
    if (next === '{') {
      const close = matchingBrace(text, index + 2);
      if (close === -1) return true;
      const inner = text.slice(index + 2, close);
      if (parameterExpansionMutates(inner)) return true;
      if (expansionCanExecute(inner)) return true;
      index = close;
    }
  }
  return false;
}

function stripHeredocBodies(command: string): HeredocStrip {
  const lines = command.split('\n');
  const out: string[] = [];
  const scanState = createHeredocScanState();
  let index = 0;
  while (index < lines.length) {
    // Join backslash-newline continuations for the COMMAND line only.
    // Bash splices these before tokenizing, but a quoted heredoc body
    // is read verbatim (no splice), so the body loop below uses raw lines.
    let line = lines[index]!;
    let consumed = 1;
    while (true) {
      const slashes = /\\+$/.exec(line)?.[0].length ?? 0;
      // Track quotes and comments: a trailing backslash inside a comment
      // is comment text, not a continuation (bash ends the comment at the
      // newline regardless).
      let single = false;
      let double = false;
      let inComment = false;
      let wordStart = true;
      for (let ci = 0; ci < line.length; ci++) {
        const ch = line[ci]!;
        if (inComment) break;
        if (!single && ch === '\\' && ci + 1 < line.length) {
          ci++;
          wordStart = false;
          continue;
        }
        if (ch === "'" && !double) {
          single = !single;
          wordStart = false;
          continue;
        }
        if (ch === '"' && !single) {
          double = !double;
          wordStart = false;
          continue;
        }
        if (!single && !double && ch === '#' && wordStart) {
          inComment = true;
          break;
        }
        wordStart = ' \t;&|()<>'.includes(ch);
      }
      if (
        single ||
        inComment ||
        slashes % 2 === 0 ||
        index + consumed >= lines.length
      )
        break;
      line = line.slice(0, -1) + lines[index + consumed]!;
      consumed++;
    }
    const markers = findHeredocMarkers(line, scanState);
    if (markers === null) return { kind: 'unresolved' };
    let rewritten = '';
    let cursor = 0;
    for (const marker of markers) {
      if (marker.startIndex < cursor) return { kind: 'unresolved' };
      // A shell/interpreter receiver executes the body as a script; keep the
      // marker and body visible so the later stages see the commands inside.
      if (marker.receiver && STDIN_EXECUTING_PROGRAMS.has(marker.receiver)) {
        rewritten += line.slice(cursor, marker.endIndex);
      } else {
        rewritten += line.slice(cursor, marker.startIndex) + '< /dev/null';
      }
      cursor = marker.endIndex;
    }
    out.push(rewritten + line.slice(cursor));
    if (
      markers.length > 0 &&
      (scanState.single || scanState.double || scanState.backtick)
    ) {
      return { kind: 'unresolved' };
    }
    // Consume heredoc bodies from the ORIGINAL physical lines (no splice).
    // Bash reads a substitution's heredoc body before the enclosing line's,
    // so markers inside $(…) consume their bodies first.
    let bodyStart = index + consumed;
    const substitutionSpans: Array<[number, number]> = [];
    {
      let si = 0;
      let sq = false;
      let dq = false;
      while (si < line.length) {
        const ch = line[si]!;
        if (!sq && ch === '\\' && si + 1 < line.length) {
          si += 2;
          continue;
        }
        if (ch === "'" && !dq) {
          sq = !sq;
          si++;
          continue;
        }
        if (ch === '"' && !sq) {
          dq = !dq;
          si++;
          continue;
        }
        if (!sq && ch === '$' && line[si + 1] === '(' && line[si + 2] !== '(') {
          const end = findSubstitutionEnd(line, si + 2);
          if (end !== -1) {
            substitutionSpans.push([si, end]);
            si = end + 1;
            continue;
          }
        }
        si++;
      }
    }
    const isInsideSubstitution = (pos: number) =>
      substitutionSpans.some(([s, e]) => pos > s && pos < e);
    const innerMarkers = markers.filter((m) =>
      isInsideSubstitution(m.startIndex),
    );
    const outerMarkers = markers.filter(
      (m) => !isInsideSubstitution(m.startIndex),
    );
    for (const marker of [...innerMarkers, ...outerMarkers]) {
      const executesBody =
        marker.receiver !== undefined &&
        STDIN_EXECUTING_PROGRAMS.has(marker.receiver);
      const bodyLines: string[] = [];
      let bi = bodyStart;
      while (bi < lines.length) {
        let body = lines[bi]!;
        if (marker.stripTabs) body = body.replace(/^\t+/, '');
        if (!marker.quoted) {
          while (bi + 1 < lines.length) {
            const slashes = /\\+$/.exec(body)?.[0].length ?? 0;
            if (slashes % 2 === 0) break;
            let next = lines[++bi]!;
            if (marker.stripTabs) next = next.replace(/^\t+/, '');
            body = body.slice(0, -1) + next;
          }
        }
        bi++;
        if (body === marker.delimiter) break;
        bodyLines.push(body);
      }
      bodyStart = bi;
      if (executesBody) {
        // The child shell runs these lines as a script; surface them so the
        // guard's own segment scan sees the relocated git inside the body.
        out.push(...bodyLines);
      } else if (
        !marker.quoted &&
        expansionCanExecute(joinContinuations(bodyLines.join('\n')))
      ) {
        return { kind: 'expanding' };
      }
    }
    index = bodyStart;
  }
  return { kind: 'ok', text: out.join('\n') };
}

// Remove comments before their quotes or separators can confuse either scan.
function stripBashComments(command: string): string {
  let result = '';
  let single = false;
  let double = false;
  let backtick = false;
  let substitution = 0;
  let wordStart = true;
  const quoteStack: Array<[boolean, boolean]> = [];
  for (let index = 0; index < command.length; index++) {
    const character = command[index]!;
    const next = command[index + 1];
    if (!single && !double && !backtick && character === '$' && next === "'") {
      const end = skipAnsiCQuote(command, index);
      result += command.slice(index, end);
      index = end - 1;
      wordStart = false;
      continue;
    }
    if (!single && !double && !backtick && character === '$' && next === '(') {
      const end = findLiteralArithmeticExpansionEnd(command, index);
      if (end !== -1) {
        result += command.slice(index, end + 1);
        index = end;
        wordStart = false;
        continue;
      }
    }
    if (!single && character === '\\' && index + 1 < command.length) {
      result += character + command[index + 1];
      index++;
      wordStart = false;
      continue;
    }
    if (!single && character === '`') {
      backtick = !backtick;
      result += character;
      wordStart = false;
      continue;
    }
    if (!single && !backtick && character === '$' && next === '(') {
      quoteStack.push([single, double]);
      single = false;
      double = false;
      substitution++;
      result += '$(';
      index++;
      wordStart = true;
      continue;
    }
    if (
      !backtick &&
      substitution > 0 &&
      character === ')' &&
      !single &&
      !double
    ) {
      const enclosing = quoteStack.pop();
      single = enclosing?.[0] ?? false;
      double = enclosing?.[1] ?? false;
      substitution--;
      result += character;
      wordStart = false;
      continue;
    }
    if (!backtick && character === "'" && !double) {
      single = !single;
      result += character;
      wordStart = false;
      continue;
    }
    if (!backtick && character === '"' && !single) {
      double = !double;
      result += character;
      wordStart = false;
      continue;
    }
    if (single || double || backtick) {
      result += character;
      wordStart = false;
      continue;
    }
    if (character === '#' && wordStart) {
      const newline = command.indexOf('\n', index);
      if (newline === -1) break;
      index = newline - 1;
      continue;
    }
    result += character;
    wordStart = ' \t;&|()<>\n'.includes(character);
  }
  return result;
}

function readTopLevelSeparators(
  command: string,
  bashComments: boolean,
): string[] {
  const separators: string[] = [];
  let single = false;
  let double = false;
  let backtick = false;
  let substitution = 0;
  let wordStart = true;
  let segmentStart = 0;
  const quoteStack: Array<[boolean, boolean]> = [];
  const addSeparator = (separator: string, index: number, length = 1) => {
    if (command.slice(segmentStart, index).trim()) separators.push(separator);
    segmentStart = index + length;
  };
  for (let index = 0; index < command.length; index++) {
    const character = command[index]!;
    const next = command[index + 1];
    if (!single && !double && !backtick && character === '$' && next === "'") {
      index = skipAnsiCQuote(command, index) - 1;
      wordStart = false;
      continue;
    }
    if (!single && !double && !backtick && character === '$' && next === '(') {
      const end = findLiteralArithmeticExpansionEnd(command, index);
      if (end !== -1) {
        index = end;
        wordStart = false;
        continue;
      }
    }
    if (!single && character === '\\' && index + 1 < command.length) {
      index++;
      wordStart = false;
      continue;
    }
    if (!single && character === '`') {
      backtick = !backtick;
      wordStart = false;
      continue;
    }
    if (!single && !backtick && character === '$' && next === '(') {
      quoteStack.push([single, double]);
      single = false;
      double = false;
      substitution++;
      index++;
      wordStart = false;
      continue;
    }
    if (
      !backtick &&
      substitution > 0 &&
      character === ')' &&
      !single &&
      !double
    ) {
      const enclosing = quoteStack.pop();
      single = enclosing?.[0] ?? false;
      double = enclosing?.[1] ?? false;
      substitution--;
      wordStart = false;
      continue;
    }
    if (!backtick && character === "'" && !double) {
      single = !single;
      wordStart = false;
      continue;
    }
    if (!backtick && character === '"' && !single) {
      double = !double;
      wordStart = false;
      continue;
    }
    if (single || double || backtick || substitution > 0) continue;
    if (bashComments && character === '#' && wordStart) {
      const newline = command.indexOf('\n', index);
      if (newline === -1) break;
      index = newline - 1;
      continue;
    }
    if (character === '&' && next === '&') {
      addSeparator('&&', index, 2);
      index++;
    } else if (character === '&' && next === '>') {
      // `&>` / `&>>` redirects stdout+stderr; the `&` is not a separator.
      index += command[index + 2] === '>' ? 2 : 1;
    } else if (
      character === '&' &&
      (command[index - 1] === '>' || command[index - 1] === '<')
    ) {
      // `>&2` / `<&fd` — the `&` is part of a file-descriptor redirect.
    } else if (character === '&') {
      // A lone `&` backgrounds the command in its own subshell.
      addSeparator('&', index);
    } else if (character === '|' && next === '|') {
      addSeparator('||', index, 2);
      index++;
    } else if (character === '|' && next === '&') {
      addSeparator('|', index, 2);
      index++;
    } else if (character === '|') {
      if (command[index - 1] !== '>') addSeparator('|', index);
    } else if (character === ';' || character === '\n') {
      addSeparator(character, index);
    }
    wordStart = ' \t;&|()<>\n'.includes(character);
  }
  const tail = command.slice(segmentStart).trim();
  if (!tail) {
    // Only reconcile separators that cannot carry subshell meaning; a
    // trailing `&` backgrounds the last segment and `isPipeComponent`
    // reads it to scope that segment's cwd/exports.
    const last = separators.at(-1);
    if (last === ';' || last === '\n') separators.pop();
  }
  return separators;
}

interface CommandEvaluation {
  readonly denial?: GuardDenial;
  readonly cwdAfter: string | undefined;
  // Environment state the payload leaves behind. Only a construct that runs
  // in the current shell (`eval`) propagates it back to the caller.
  readonly exportedAfter?: PrefixState;
  readonly allExportAfter?: boolean;
  readonly shellLocalsAfter?: ReadonlyMap<string, GuardToken>;
}

async function evaluateCommandWithCwd(
  command: string,
  startCwd: string | undefined,
  entryCwd: string | undefined,
  context: GuardEvaluationContext,
  depth: number,
  scope: EvaluationScope = { relink: { targets: [], gitDir: false } },
): Promise<CommandEvaluation> {
  let trackedCwd = startCwd;
  // Assignments this command exported into the environment of everything that
  // runs after them, and whether `set -a` made plain assignments exported.
  const exported: PrefixState = { relocations: [], unresolved: false };
  let allExport = scope.allExport ?? false;
  // GIT_* assignments made without `export`. They stay shell-local until a
  // name-only `export GIT_DIR` promotes them into the environment.
  const shellLocals = scope.locals ?? new Map<string, GuardToken>();
  // `alias g='git …'` and `f() { git …; }` both make a later bare word run a
  // body defined earlier; without them that word is an opaque `other` run.
  const definedBodies =
    scope.definedBodies ?? new Map<string, { body: string; alias: boolean }>();
  // Names carrying the export attribute from a name-only `export KEY`; a
  // later assignment to one of them reaches the git subprocess.
  const exportedNames = scope.exportedNames ?? new Set<string>();
  // Function bodies that `splitCommands` cut across segments cannot be
  // replayed verbatim, so the name is recorded as Git-shaped instead and the
  // later bare word answers to the unrecognized-program containment rule.
  const gitShapedNames = scope.gitShapedNames ?? new Set<string>();
  const exportedFunctions = scope.exportedFunctions ?? new Set<string>();
  let insideDefinition: string | undefined;
  let definitionBody = '';
  // Paths a run in this command may have re-pointed. Any containment the
  // guard proves for one of them afterwards is proved against the old target.
  // Shared with every nested evaluation, in both directions.
  const relinkedTargets = scope.relink.targets;
  // Exported relocations reach every later command, including the ones nested
  // inside a wrapper payload or a substitution body.
  const activeContext = (): GuardEvaluationContext =>
    exported.relocations.length > 0 || exported.unresolved
      ? {
          canonicalEffectiveCwd: context.canonicalEffectiveCwd,
          ambientRelocations: [
            ...context.ambientRelocations,
            ...exported.relocations,
          ],
          ambientUnresolved: context.ambientUnresolved || exported.unresolved,
        }
      : context;
  let subshellDepth = 0;
  interface ShellStateSnapshot {
    readonly cwd: string | undefined;
    readonly relocations: GitEnvRelocation[];
    readonly unresolved: boolean;
    readonly allExport: boolean;
    readonly locals: Array<[string, GuardToken]>;
  }
  const snapshotShellState = (): ShellStateSnapshot => ({
    cwd: trackedCwd,
    relocations: [...exported.relocations],
    unresolved: exported.unresolved,
    allExport,
    locals: [...shellLocals],
  });
  const restoreShellState = (
    snapshot: ShellStateSnapshot | undefined,
  ): void => {
    if (snapshot === undefined) return;
    trackedCwd = snapshot.cwd;
    exported.relocations.length = 0;
    exported.relocations.push(...snapshot.relocations);
    exported.unresolved = snapshot.unresolved;
    allExport = snapshot.allExport;
    shellLocals.clear();
    for (const [key, token] of snapshot.locals) shellLocals.set(key, token);
  };
  const subshellCwds: ShellStateSnapshot[] = [];
  // Replay a recorded alias/function body in the current shell, propagating
  // its cwd and shell state back — an alias keeps the invocation's trailing
  // argv, a function receives args through `$@`.
  const invokeDefinedBody = async (
    programToken: string,
    run: GuardToken[],
  ): Promise<GuardDenial | undefined> => {
    const defined = definedBodies.get(programToken)!;
    if (depth >= MAX_PAYLOAD_RECURSION_DEPTH) return denyDynamicRelocation();
    let replay = defined.body;
    // Skip redirect/fd operands the way `readProgramWord` does, so a decoy
    // `> name` before the call does not truncate the prefix-assignment scan and
    // drop the call's leading `VAR=val` relocations.
    const programIndex = run.findIndex(
      (token) =>
        !token.redirect && !token.ambiguousFd && token.text === programToken,
    );
    if (defined.alias) {
      const args = joinArgvTexts(run.slice(programIndex + 1));
      if (args.length > 0) replay = `${replay} ${args}`;
    }
    // `VAR=val name` puts the assignment in the call's environment, so the
    // body's git sees it — record the leading assignments as ambient.
    const prefix: PrefixState = { relocations: [], unresolved: false };
    for (const token of run.slice(0, programIndex)) {
      if (leadingEnvAssignmentKey(token.text) !== null) {
        recordEnvAssignment(token, prefix);
      }
    }
    const base = activeContext();
    const bodyContext: GuardEvaluationContext =
      prefix.relocations.length > 0 || prefix.unresolved
        ? {
            canonicalEffectiveCwd: base.canonicalEffectiveCwd,
            ambientRelocations: [
              ...base.ambientRelocations,
              ...prefix.relocations,
            ],
            ambientUnresolved: base.ambientUnresolved || prefix.unresolved,
          }
        : base;
    const nested = await evaluateCommandWithCwd(
      replay,
      trackedCwd,
      entryCwd,
      bodyContext,
      depth + 1,
      {
        relink: scope.relink,
        locals: shellLocals,
        exportedNames,
        allExport,
        definedBodies,
        gitShapedNames,
        exportedFunctions,
      },
    );
    if (nested.denial) return nested.denial;
    trackedCwd = nested.cwdAfter;
    if (nested.exportedAfter) {
      exported.relocations.push(...nested.exportedAfter.relocations);
      if (nested.exportedAfter.unresolved) exported.unresolved = true;
    }
    if (nested.allExportAfter !== undefined) allExport = nested.allExportAfter;
    for (const [key, token] of nested.shellLocalsAfter ?? []) {
      shellLocals.set(key, token);
    }
    return undefined;
  };

  // A cmd rewrite pair can straddle a command separator (`%A && git -C %B`
  // pairs across the `&&`), so the whole text is checked before splitting.
  const platformNow = process.platform;
  const shellNow = getShellConfiguration().shell;
  const windowsNative = platformNow === 'win32' && shellNow !== 'bash';
  // Heredocs are a POSIX shell construct: on the Windows lanes the marker
  // line's body lines are separate commands, so stripping them would hide
  // commands the executed text really runs.
  const heredocStrip: HeredocStrip = windowsNative
    ? { kind: 'ok', text: command }
    : stripHeredocBodies(command);
  if (heredocStrip.kind !== 'ok') {
    return {
      denial: {
        allowed: false,
        reason:
          heredocStrip.kind === 'expanding'
            ? EXPANDING_HEREDOC_DENIAL
            : UNPARSEABLE_COMMAND_DENIAL,
      },
      cwdAfter: trackedCwd,
    };
  }
  const strippedCommand = heredocStrip.text;
  if (containsCmdRewriteSyntax(strippedCommand, platformNow, shellNow)) {
    return {
      denial: { allowed: false, reason: CMD_REWRITE_SYNTAX_DENIAL },
      cwdAfter: trackedCwd,
    };
  }
  if (containsUnmodelledWindowsSyntax(strippedCommand, platformNow, shellNow)) {
    return {
      denial: { allowed: false, reason: WINDOWS_UNMODELLED_SYNTAX_DENIAL },
      cwdAfter: trackedCwd,
    };
  }
  // The Windows separator pre-pass must normalize the WHOLE text once,
  // before any stage reads it: splitCommands and readTopLevelSeparators scan
  // it too, and a rewrite applied per stage lets the stages disagree about
  // where one command ends (`cd <out>\&& git reset --hard`). A nested
  // payload re-normalizes an already-normalized body; that is harmless —
  // the `"\\"` form is a fixed point and Windows path resolution collapses
  // duplicated separators.
  const normalizedCommand = preserveWindowsPathSeparators(
    strippedCommand,
    platformNow,
    shellNow,
  );
  // splitCommands has no comment awareness: a `|` or `;` inside a `#`
  // comment becomes a phantom segment. Strip comments first (bash lanes
  // only) so both views see the same command boundaries.
  const commentStripped = windowsNative
    ? normalizedCommand
    : stripBashComments(normalizedCommand);
  const segments = splitCommands(commentStripped);
  const separators = readTopLevelSeparators(commentStripped, false);
  const separatorsMatch =
    separators.length === segments.length - 1 ||
    (separators.length === segments.length && separators.at(-1) === '&');
  if (
    !windowsNative &&
    !separatorsMatch &&
    separators.some((separator) => separator === '|' || separator === '&')
  ) {
    return {
      denial: { allowed: false, reason: UNPARSEABLE_COMMAND_DENIAL },
      cwdAfter: trackedCwd,
    };
  }
  const backgroundedSegments = new Set<number>();
  for (const [index, separator] of separators.entries()) {
    if (separator !== '&') continue;
    // `&` scopes the whole AND-OR list, but not an earlier `;`-separated run.
    for (let current = index; current >= 0; current--) {
      backgroundedSegments.add(current);
      const previous = separators[current - 1];
      if (previous !== '&&' && previous !== '||') break;
    }
  }
  const isPipeComponent = (index: number): boolean =>
    // A PowerShell pipeline runs every stage in the one session — a `cd` on
    // either side outlives the pipe — so no segment is scoped there.
    windowsNative && shellNow === 'powershell'
      ? false
      : separatorsMatch
        ? // Pipeline stages and complete backgrounded AND-OR lists are scoped.
          separators[index - 1] === '|' ||
          separators[index] === '|' ||
          backgroundedSegments.has(index)
        : // Structural disagreement with `splitCommands`: scope every segment
          // rather than guess which ones ran in a subshell.
          separators.some(
            (separator) => separator === '|' || separator === '&',
          );
  for (const [segmentIndex, segment] of segments.entries()) {
    const pipeComponent = isPipeComponent(segmentIndex);
    const cwdBeforeSegment = trackedCwd;
    const definedBodiesBefore = pipeComponent
      ? new Map(definedBodies)
      : undefined;
    const gitShapedNamesBefore = pipeComponent
      ? new Set(gitShapedNames)
      : undefined;
    const exportedNamesBefore = pipeComponent
      ? new Set(exportedNames)
      : undefined;
    const exportedFunctionsBefore = pipeComponent
      ? new Set(exportedFunctions)
      : undefined;
    const shellLocalsBefore = pipeComponent ? new Map(shellLocals) : undefined;
    const exportedBefore = pipeComponent
      ? {
          relocations: [...exported.relocations],
          unresolved: exported.unresolved,
        }
      : undefined;
    const allExportBefore = allExport;
    const substitutions = extractCommandSubstitutions(segment);
    const tokenized =
      substitutions === null ? null : tokenizeSegment(segment, subshellDepth);
    const runs = tokenized?.runs ?? null;
    if (runs === null) {
      return {
        denial: { allowed: false, reason: UNPARSEABLE_COMMAND_DENIAL },
        cwdAfter: trackedCwd,
      };
    }
    // `name() { … }` — shell-quote reports the parentheses as operators, so
    // the header is recognised on the raw segment. The body runs wherever the
    // name is later used, which is what the recorded shape stands in for.
    // `alias`/function definitions are bash semantics; on the Windows lanes
    // the same text defines nothing, so recording a shadow there would make
    // the replay hide the real program the shell executes.
    const functionHeader = windowsNative
      ? null
      : (/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)/.exec(segment) ??
        // The `function NAME` keyword form, with the `()` optional.
        /^\s*function\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(segment));
    if (functionHeader) {
      insideDefinition = functionHeader[1]!;
      // Start the body at the first `{`; the header before it is not code.
      const braceAt = segment.indexOf('{');
      definitionBody = braceAt >= 0 ? segment.slice(braceAt + 1) : '';
    } else if (insideDefinition !== undefined) {
      definitionBody += `\n${segment}`;
    }
    if (insideDefinition !== undefined) {
      if (segment.includes('}')) {
        // Record the whole body so a later call replays it — a `-C <outside>`
        // or a `cd` inside it is then seen, not just the name.
        const closeAt = definitionBody.lastIndexOf('}');
        const body = (
          closeAt >= 0 ? definitionBody.slice(0, closeAt) : definitionBody
        ).trim();
        if (body.length > 0 && !pipeComponent) {
          definedBodies.set(insideDefinition, { body, alias: false });
        }
        insideDefinition = undefined;
      }
      continue;
    }

    // A substitution body executes before the command it is embedded in, in a
    // subshell of the current directory, so its cwd changes do not escape it.
    for (const body of substitutions!) {
      if (depth >= MAX_PAYLOAD_RECURSION_DEPTH) {
        return { denial: denyDynamicRelocation(), cwdAfter: trackedCwd };
      }
      const nested = await evaluateCommandWithCwd(
        body,
        trackedCwd,
        entryCwd,
        activeContext(),
        depth + 1,
        // A substitution runs in a subshell: it inherits the variables, the
        // option state and the definitions, but its own changes die with it,
        // so it gets copies and nothing is merged back.
        {
          relink: scope.relink,
          locals: new Map(shellLocals),
          exportedNames: new Set(exportedNames),
          allExport,
          definedBodies: new Map(definedBodies),
          gitShapedNames: new Set(gitShapedNames),
          // A subshell inherits `export -f` functions too; copy so its own
          // definitions and removals die with it.
          exportedFunctions: new Set(exportedFunctions),
        },
      );
      if (nested.denial) {
        return { denial: nested.denial, cwdAfter: trackedCwd };
      }
    }
    for (const { tokens: run, depth: runDepth } of runs) {
      while (runDepth > subshellDepth) {
        subshellCwds.push(snapshotShellState());
        subshellDepth++;
      }
      while (runDepth < subshellDepth) {
        // Leaving `( … )`: everything the subshell changed dies with it —
        // its cwd, its exports and its shell-local variables.
        restoreShellState(subshellCwds.pop());
        subshellDepth--;
      }
      // A removal builtin (`unset`/`unalias`/`export -n`) retracts a shadow,
      // but deciding exactly which name it drops is general shell semantics
      // this guard does not model: `unset NAME` removes a same-name variable
      // before the function, `enable -n unset` turns the builtin into a no-op,
      // a `command`/`builtin` prefix or a `( … )` subshell changes what runs,
      // and fused flag clusters (`-nf`) hide the mode. Whenever a removal
      // could retract a name we track as a shadow, fail closed rather than
      // trust a now-doubtful replay of the harmless body.
      // Bash strips redirections from argv, so skip redirect/fd operands the
      // same way `readProgramWord` does before (and between) `command`/
      // `builtin` prefixes — otherwise a leading `2>/dev/null` hides the
      // `command unset` that really removes the shadow.
      let removalStart = 0;
      const skipRedirectOperands = (): void => {
        while (
          removalStart < run.length &&
          (run[removalStart]!.redirect || run[removalStart]!.ambiguousFd)
        ) {
          removalStart++;
        }
      };
      skipRedirectOperands();
      let hasCommandPrefix = false;
      while (
        removalStart < run.length &&
        (run[removalStart]!.text === 'command' ||
          run[removalStart]!.text === 'builtin')
      ) {
        // Bash resolves a function before the `command`/`builtin` builtin, so
        // a shadowed prefix word runs its own body — leave it for the shadow
        // dispatch rather than treating it as a bypass to the real builtin.
        if (definedBodies.has(run[removalStart]!.text)) break;
        hasCommandPrefix = true;
        removalStart++;
        while (
          removalStart < run.length &&
          (run[removalStart]!.text.startsWith('-') ||
            run[removalStart]!.redirect ||
            run[removalStart]!.ambiguousFd)
        ) {
          removalStart++;
        }
      }
      const removalTokens = run.slice(removalStart);
      const removalProgram = readProgramWord(removalTokens);
      // A function shadowing `unset`/`unalias`/`export` runs its body instead
      // of the builtin (unless `command`/`builtin` bypassed the lookup), so
      // let the normal shadow dispatch replay it rather than treating the run
      // as a builtin removal that changes nothing.
      const shadowedBuiltin =
        !hasCommandPrefix &&
        removalProgram !== undefined &&
        definedBodies.has(removalProgram);
      const isRemoval =
        !shadowedBuiltin &&
        (removalProgram === 'unset' ||
          removalProgram === 'unalias' ||
          (removalProgram === 'export' &&
            removalTokens.some((token) => /^-[A-Za-z]*n/.test(token.text))));
      if (isRemoval) {
        const clearsAll = removalTokens.some((token) =>
          /^-[A-Za-z]*a/.test(token.text),
        );
        const touchesShadow = (name: string): boolean =>
          definedBodies.has(name) ||
          gitShapedNames.has(name) ||
          exportedFunctions.has(name);
        const anyShadow =
          definedBodies.size > 0 ||
          gitShapedNames.size > 0 ||
          exportedFunctions.size > 0;
        const retractsShadow =
          (clearsAll && anyShadow) ||
          removalTokens
            .slice(1)
            .some(
              (token) =>
                !token.text.startsWith('-') &&
                (token.dynamic || touchesShadow(token.text)),
            );
        if (retractsShadow) {
          return {
            denial: { allowed: false, reason: SHADOW_REMOVAL_DENIAL },
            cwdAfter: trackedCwd,
          };
        }
        // `unset NAME` / `unset -v NAME` drops a tracked variable, so a later
        // `$NAME` must stop expanding to its stale value — bash leaves it empty
        // (an unresolved reference the guard then fails closed on). `unset -f`
        // is functions-only and leaves variables intact.
        if (
          removalProgram === 'unset' &&
          !removalTokens.some((token) => token.text === '-f')
        ) {
          for (const token of removalTokens.slice(1)) {
            if (!token.text.startsWith('-')) shellLocals.delete(token.text);
          }
        }
        // Any other removal that names only untracked state is a genuine no-op.
        continue;
      }
      // A recorded function shadows a builtin or the git program, and bash
      // resolves it before either. `command`/`builtin` name a different
      // program word, so they bypass this naturally.
      const invoked = readProgramWord(run);
      if (
        invoked !== undefined &&
        definedBodies.has(invoked) &&
        readFunctionName(run) === undefined &&
        readAliasDefinitions(run).length === 0
      ) {
        const denial = await invokeDefinedBody(invoked, run);
        if (denial) return { denial, cwdAfter: trackedCwd };
        continue;
      }
      const analysis = analyzeRun(run, platformNow);
      switch (analysis.kind) {
        case 'cd': {
          const target =
            analysis.target === undefined
              ? undefined
              : expandShellLocals(analysis.target, shellLocals);
          if (analysis.variant === 'popd' || target === undefined) {
            // `popd`, bare `cd` ($HOME), and dir-stack rotations land the
            // shell somewhere the daemon cannot resolve statically.
            trackedCwd = undefined;
            break;
          }
          if (isDynamicPathValue(target)) {
            trackedCwd = undefined;
            break;
          }
          if (analysis.physical) {
            // `cd -P` resolves each component through its symlinks, so
            // `link/..` is the parent of the symlink's real target rather
            // than the directory the link sits in.
            trackedCwd =
              trackedCwd === undefined && !path.isAbsolute(target.text)
                ? undefined
                : await resolvePhysicalPath(trackedCwd ?? '', target.text);
            break;
          }
          if (path.isAbsolute(target.text)) {
            trackedCwd = target.text;
            break;
          }
          trackedCwd =
            trackedCwd === undefined
              ? undefined
              : path.resolve(trackedCwd, target.text);
          break;
        }
        case 'payload': {
          if (depth >= MAX_PAYLOAD_RECURSION_DEPTH) {
            return { denial: denyDynamicRelocation(), cwdAfter: trackedCwd };
          }
          const inherited = activeContext();
          const ambient: GuardEvaluationContext = {
            canonicalEffectiveCwd: inherited.canonicalEffectiveCwd,
            ambientRelocations: [
              ...inherited.ambientRelocations,
              ...analysis.state.relocations,
            ],
            ambientUnresolved:
              inherited.ambientUnresolved || analysis.state.unresolved,
          };
          // The payload keeps the outermost run's entry cwd as its
          // containment basis: re-basing it to the tracked cwd would let a
          // preceding `cd` disappear inside the wrapper.
          const nested = await evaluateCommandWithCwd(
            analysis.payload,
            trackedCwd,
            entryCwd,
            ambient,
            depth + 1,
            {
              relink: scope.relink,
              // `eval` runs in this very shell, so it sees these variables
              // and the export attributes; a `sh -c` subprocess inherits only
              // exported ones.
              ...(analysis.propagatesCwd
                ? {
                    locals: shellLocals,
                    exportedNames,
                    allExport,
                    definedBodies,
                    gitShapedNames,
                    exportedFunctions,
                  }
                : analysis.importsExportedFunctions
                  ? {
                      // Only bash imports `export -f` functions. A `-c`
                      // subprocess is a separate process: copy the set so a
                      // child `unset -f` cannot retract the parent's exports,
                      // and drop any function whose `BASH_FUNC_*` entry an
                      // `env -u` stripped before the child started.
                      definedBodies: new Map(
                        [...definedBodies].filter(
                          ([name]) =>
                            exportedFunctions.has(name) &&
                            !envUnsetRemovesFunction(name, analysis.state),
                        ),
                      ),
                      exportedFunctions: new Set(
                        [...exportedFunctions].filter(
                          (name) =>
                            !envUnsetRemovesFunction(name, analysis.state),
                        ),
                      ),
                    }
                  : {}),
            },
          );
          if (nested.denial) {
            return { denial: nested.denial, cwdAfter: trackedCwd };
          }
          if (analysis.propagatesCwd) {
            // `eval` runs in the current shell, so everything it changed —
            // the cwd, exported relocations and `set -a` — outlives it.
            trackedCwd = nested.cwdAfter;
            if (nested.exportedAfter) {
              exported.relocations.push(...nested.exportedAfter.relocations);
              if (nested.exportedAfter.unresolved) exported.unresolved = true;
            }
            if (nested.allExportAfter !== undefined) {
              allExport = nested.allExportAfter;
            }
            for (const [key, token] of nested.shellLocalsAfter ?? []) {
              shellLocals.set(key, token);
            }
          }
          break;
        }
        case 'git': {
          const invocation = readGitInvocation(analysis.tokens);
          // A path this command relinked defeats a containment check made
          // afterwards. A relinked `.git` redirects discovery for every later
          // command; otherwise only a run that resolves one of those very
          // paths is affected, so `mv old new && git add -A` stays allowed.
          const resolvedRelocations = [
            ...invocation.cwdTargets,
            ...invocation.gitDirTargets,
            ...invocation.workTreeTargets,
          ].map((target) =>
            trackedCwd === undefined
              ? target.text
              : path.resolve(trackedCwd, target.text),
          );
          if (trackedCwd !== undefined && trackedCwd !== entryCwd) {
            resolvedRelocations.push(trackedCwd);
          }
          if (
            scope.relink.gitDir ||
            resolvedRelocations.some((target) =>
              relinkedTargets.some(
                (relinked) =>
                  target === relinked ||
                  isWithinRoot(target, relinked) ||
                  isWithinRoot(relinked, target),
              ),
            )
          ) {
            return {
              denial: denyDynamicRelocation(),
              cwdAfter: trackedCwd,
            };
          }
          const denial = await evaluateGitInvocation(
            invocation,
            analysis.state,
            trackedCwd,
            entryCwd,
            activeContext(),
          );
          if (denial) return { denial, cwdAfter: trackedCwd };
          break;
        }
        case 'dynamic-program': {
          const inherited = activeContext();
          const expanded = analysis.rest.map((token) =>
            expandShellLocals(token, shellLocals),
          );
          // The program word is unreadable, so it may be `ln`: record its
          // operands as possibly re-pointed. A `.git` among them redirects
          // discovery for everything after it; an ordinary one still has to
          // be recorded, or a later `git -C <that path>` is validated against
          // what the path pointed at before the command replaced it.
          for (const operand of expanded) {
            if (operand.text.startsWith('-') || operand.dynamic) continue;
            if (trackedCwd === undefined) {
              scope.relink.gitDir = true;
              continue;
            }
            const resolved = path.resolve(trackedCwd, operand.text);
            if (path.basename(resolved) === '.git') scope.relink.gitDir = true;
            else relinkedTargets.push(resolved);
          }
          if (
            analysis.state.unresolved ||
            analysis.state.relocations.length > 0 ||
            inherited.ambientUnresolved ||
            inherited.ambientRelocations.length > 0 ||
            hasGitRelocationMarker(expanded) ||
            expanded.some((token) =>
              TEXT_RELOCATION_MARKER_PATTERN.test(token.text),
            )
          ) {
            return { denial: denyDynamicRelocation(), cwdAfter: trackedCwd };
          }
          // A program word the daemon cannot read is at least as opaque as an
          // unrecognized one, so it answers to the same containment rule —
          // and when the shell has already left the boundary, an unreadable
          // program word is undecidable rather than harmless.
          if (
            trackedCwd === undefined ||
            !isWithinRoot(
              await realpathNearestExistingAsync(trackedCwd),
              inherited.canonicalEffectiveCwd,
            )
          ) {
            return { denial: denyDynamicRelocation(), cwdAfter: trackedCwd };
          }
          const denial = await evaluateUnrecognizedRun(
            expanded,
            analysis.state,
            trackedCwd,
            inherited,
            scope.relink,
          );
          if (denial) return { denial, cwdAfter: trackedCwd };
          break;
        }
        case 'undecidable':
          return {
            denial: { allowed: false, reason: UNDECIDABLE_PAYLOAD_DENIAL },
            cwdAfter: trackedCwd,
          };
        case 'export': {
          exported.relocations.push(...analysis.state.relocations);
          if (analysis.state.unresolved) exported.unresolved = true;
          if (analysis.operands.some((op) => op.text === '-f')) {
            for (const op of analysis.operands) {
              if (!op.text.startsWith('-') && !op.dynamic) {
                exportedFunctions.add(op.text);
              }
            }
          }
          // `export GIT_DIR` with no `=` exports whatever an earlier
          // shell-local assignment left in that name — and, because the
          // export *attribute* sticks to the name, whatever a later one puts
          // there as well.
          for (const operand of analysis.operands) {
            if (leadingEnvAssignmentKey(operand.text) !== null) continue;
            if (operand.dynamic) {
              // `export $NAME` can promote any assignment made earlier.
              exported.unresolved = true;
              continue;
            }
            const pending = shellLocals.get(operand.text);
            if (pending) recordEnvAssignment(pending, exported);
            if (
              GIT_DIR_ENV_KEYS.has(operand.text) ||
              GIT_WORK_TREE_ENV_KEYS.has(operand.text) ||
              GIT_UNRESOLVABLE_ENV_KEYS.has(operand.text) ||
              GIT_PROGRAM_ENV_KEYS.has(operand.text)
            ) {
              exportedNames.add(operand.text);
            }
          }
          const denial = await evaluateUnrecognizedRun(
            run,
            analysis.state,
            trackedCwd,
            activeContext(),
            scope.relink,
          );
          if (denial) return { denial, cwdAfter: trackedCwd };
          break;
        }
        case 'all-export':
          allExport = true;
          // A leading `GIT_DIR=… set -a` still made that assignment; it is
          // shell-local for now, promoted the moment allexport is on.
          exported.relocations.push(...analysis.state.relocations);
          if (analysis.state.unresolved) exported.unresolved = true;
          break;
        case 'all-export-off':
          allExport = false;
          break;
        case 'other': {
          // `alias name=body …` / `name() { body }` — record, don't execute.
          const aliasDefinitions = windowsNative
            ? []
            : readAliasDefinitions(run);
          if (aliasDefinitions.length > 0) {
            for (const definition of aliasDefinitions) {
              definedBodies.set(definition.name, {
                body: definition.body,
                alias: true,
              });
            }
            break;
          }
          const definition = windowsNative ? undefined : readDefinition(run);
          if (definition) {
            definedBodies.set(definition.name, {
              body: definition.body,
              alias: false,
            });
            break;
          }
          const programToken = readProgramWord(run);
          const definitionName = windowsNative
            ? undefined
            : readFunctionName(run);
          if (definitionName) {
            if (run.some((token) => GIT_WORD_PATTERN.test(token.text))) {
              gitShapedNames.add(definitionName);
            }
            break;
          }
          if (programToken !== undefined && gitShapedNames.has(programToken)) {
            const denial = await evaluateUnrecognizedRun(
              [
                { text: programToken, dynamic: false },
                { text: 'git', dynamic: false },
              ],
              analysis.state,
              trackedCwd,
              activeContext(),
              scope.relink,
            );
            if (denial) return { denial, cwdAfter: trackedCwd };
            break;
          }
          if (programToken !== undefined && definedBodies.has(programToken)) {
            const denial = await invokeDefinedBody(programToken, run);
            if (denial) return { denial, cwdAfter: trackedCwd };
            break;
          }
          if (
            run.some((t) => PATH_EXTRACTING_PROGRAMS.has(executableBaseName(t)))
          ) {
            // An archive can place a symlink anywhere below the extraction
            // directory, so a later relocation resolving into it is suspect.
            // A path-less run that merely discovers a repository from an
            // extracted `.git` is a TOCTOU (the archive is unpacked after
            // this decision) and is left to the same limitation as the
            // symlink race rather than denying every `tar && git commit`.
            if (trackedCwd !== undefined) relinkedTargets.push(trackedCwd);
          }
          const relinkPrograms =
            platformNow === 'win32'
              ? WIN32_PATH_RELINKING_PROGRAMS
              : PATH_RELINKING_PROGRAMS;
          // Wrappers and leading assignments (`env ln …`, `X=1 ln …`) keep
          // the relinking program out of run[0], so find it in the whole
          // run — but skip ONLY that token: a relink destination may itself
          // be named like a relink program (`mv <outside> copy`), and the
          // destination is exactly the path a later containment proof
          // checks.
          const relinkProgramIndex = run.findIndex(
            (t) =>
              !t.redirect &&
              !t.ambiguousFd &&
              relinkPrograms.has(executableBaseName(t)),
          );
          if (relinkProgramIndex >= 0) {
            for (const [operandIndex, operand] of run.entries()) {
              if (operandIndex === relinkProgramIndex) continue;
              if (operand.redirect || operand.ambiguousFd) continue;
              if (operand.text.startsWith('-')) continue;
              // `/E`, `/MIR` — Windows program switches are never paths on
              // the windows-native lanes. The Git-Bash lane keeps `/…`
              // operands: there they are POSIX paths.
              if (windowsNative && operand.text.startsWith('/')) continue;
              if (operand.dynamic || trackedCwd === undefined) {
                scope.relink.gitDir = true;
                continue;
              }
              const resolved = path.resolve(trackedCwd, operand.text);
              relinkedTargets.push(resolved);
              if (path.basename(resolved) === '.git')
                scope.relink.gitDir = true;
            }
          }
          if (analysis.assignmentsOnly) {
            if (allExport) {
              // `set -a` turned this shell-local assignment into an exported
              // one straight away.
              exported.relocations.push(...analysis.state.relocations);
              if (analysis.state.unresolved) exported.unresolved = true;
            } else {
              for (const token of run) {
                const key = leadingEnvAssignmentKey(token.text);
                if (key === null) continue;
                if (exportedNames.has(key)) {
                  recordEnvAssignment(token, exported);
                  continue;
                }
                const previous = shellLocals.get(key);
                if (!isAppendAssignment(token.text) || previous === undefined) {
                  shellLocals.set(key, token);
                  continue;
                }
                // `X+=…` appends: keep the accumulated value so a later `$X`
                // expands to what the shell would run.
                shellLocals.set(key, {
                  text:
                    previous.text +
                    token.text.slice(token.text.indexOf('=') + 1),
                  dynamic: previous.dynamic || token.dynamic,
                });
              }
            }
          }
          const denial = await evaluateUnrecognizedRun(
            run,
            analysis.state,
            trackedCwd,
            activeContext(),
            scope.relink,
          );
          if (denial) return { denial, cwdAfter: trackedCwd };
          break;
        }
        default: {
          const exhaustive: never = analysis;
          void exhaustive;
          break;
        }
      }
    }
    // The tokenizer's closing depth is authoritative for what this segment
    // did with parentheses: `(cd <outside>)` opens and closes within it, so
    // the subshell's cwd must not survive into the next segment.
    while (tokenized!.endDepth < subshellDepth) {
      restoreShellState(subshellCwds.pop());
      subshellDepth--;
    }
    while (tokenized!.endDepth > subshellDepth) {
      subshellCwds.push(snapshotShellState());
      subshellDepth++;
    }
    // Both sides of a pipe run in their own subshell, so whatever this
    // segment did to the shell's directory dies with it.
    if (pipeComponent) {
      // A subshell keeps nothing: its cwd, option state, definitions,
      // exports and variables all die with it.
      trackedCwd = cwdBeforeSegment;
      allExport = allExportBefore;
      definedBodies.clear();
      for (const [k, v] of definedBodiesBefore!) definedBodies.set(k, v);
      gitShapedNames.clear();
      for (const k of gitShapedNamesBefore!) gitShapedNames.add(k);
      exportedNames.clear();
      for (const k of exportedNamesBefore!) exportedNames.add(k);
      exportedFunctions.clear();
      for (const k of exportedFunctionsBefore!) exportedFunctions.add(k);
      shellLocals.clear();
      for (const [k, v] of shellLocalsBefore!) shellLocals.set(k, v);
      exported.relocations.length = 0;
      exported.relocations.push(...exportedBefore!.relocations);
      exported.unresolved = exportedBefore!.unresolved;
    }
  }
  return {
    cwdAfter: trackedCwd,
    exportedAfter: exported,
    allExportAfter: allExport,
    shellLocalsAfter: shellLocals,
  };
}

async function evaluateBuiltInGuard(
  request: TrustedDaemonToolGuardRequest,
): Promise<ExternalToolGuardPrepareResult> {
  if (!SHELL_EXECUTING_TOOLS.has(request.toolName)) return { allowed: true };
  const command = request.arguments['command'];
  if (typeof command !== 'string') return { allowed: true };
  // SSH tools execute against a different filesystem. The trusted anchor
  // identifies that runtime; the local worktree boundary cannot validate it.
  if (readSshWorkspace(request.effectiveCwd)) return { allowed: true };

  const sessionCwd = await realpathNearestExistingAsync(request.effectiveCwd);

  // A sub-agent pinned to a worktree (`working_dir`, or `isolation`, which
  // rebinds the child Config's cwd surfaces) executes there while reporting
  // the parent session id, so the session's own directory is not where the
  // command runs. The child reports that directory; it is untrusted, so it is
  // only accepted where the daemon can verify it from state it owns: inside
  // the session's effective working directory, or inside the worktree tree
  // this very session owns (`GitWorktreeService.getWorktreesDir(sessionId)`).
  // Anywhere else the scope cannot be established and the call fails closed —
  // and the accepted directory becomes the boundary, so an isolated sub-agent
  // is contained to its own worktree rather than to its parent's checkout.
  let canonicalEffectiveCwd = sessionCwd;
  const reportedCwd = request.invocationCwd;
  if (typeof reportedCwd === 'string' && reportedCwd.length > 0) {
    const canonicalReported = await realpathNearestExistingAsync(reportedCwd);
    if (isWithinRoot(canonicalReported, sessionCwd)) {
      // `AgentTool` with `isolation: 'worktree'` provisions under
      // `<projectRoot>/.qwen/worktrees/`, which is inside the session — so
      // "inside" is not enough to leave the boundary alone. A reported
      // directory that is a checkout root in its own right is the sub-agent's
      // worktree, and containing it there is what stops one sub-agent from
      // reaching into a sibling's. An ordinary subdirectory resolves to the
      // session's own repository and changes nothing.
      if (canonicalReported !== sessionCwd) {
        let discovered: string | undefined;
        try {
          discovered = await resolveDiscoveredRepository(
            canonicalReported,
            sessionCwd,
          );
        } catch {
          return denyTarget(
            UNVERIFIABLE_SCOPE_DENIAL_PREFIX,
            canonicalReported,
            UNVERIFIABLE_SCOPE_DENIAL_HINT,
          );
        }
        if (
          discovered !== undefined &&
          (await realpathNearestExistingAsync(discovered)) === canonicalReported
        ) {
          canonicalEffectiveCwd = canonicalReported;
        }
      }
    } else {
      const ownedWorktrees = await realpathNearestExistingAsync(
        GitWorktreeService.getWorktreesDir(request.sessionId),
      );
      if (!isWithinRoot(canonicalReported, ownedWorktrees)) {
        return denyTarget(
          UNVERIFIABLE_SCOPE_DENIAL_PREFIX,
          canonicalReported,
          UNVERIFIABLE_SCOPE_DENIAL_HINT,
        );
      }
      canonicalEffectiveCwd = canonicalReported;
    }
  }

  // Normal tool permission already admitted this call, so the session's own
  // directory needs no second containment check: whoever admitted it saw the
  // command. Keep the fallback check for speculative calls that never run
  // that flow, and for a sub-agent pinned to its own worktree — the boundary
  // established above is what keeps it out of its siblings and the parent
  // checkout, and nothing in the permission flow re-establishes it.
  if (
    request.permissionChecked === true &&
    canonicalEffectiveCwd === sessionCwd
  ) {
    return { allowed: true };
  }

  // A model-supplied `directory` becomes the containment basis, so it must
  // itself stay inside the effective working directory before it is trusted.
  let startDirectory = canonicalEffectiveCwd;
  const startDirectoryValue = request.arguments['directory'];
  if (typeof startDirectoryValue === 'string') {
    startDirectory = await realpathNearestExistingAsync(
      path.resolve(canonicalEffectiveCwd, startDirectoryValue),
    );
    if (!isWithinRoot(startDirectory, canonicalEffectiveCwd)) {
      return denyTarget(OUTSIDE_TARGET_DENIAL_PREFIX, startDirectory);
    }
  }

  const { denial } = await evaluateCommandWithCwd(
    command,
    startDirectory,
    startDirectory,
    {
      canonicalEffectiveCwd,
      ambientRelocations: [],
      ambientUnresolved: false,
    },
    0,
  );
  return denial ?? { allowed: true };
}

export function createDaemonToolGuard(
  externalGuard?: ExternalToolGuardHandler,
): ExternalToolGuardHandler {
  return async (request) => {
    const trusted = request as TrustedDaemonToolGuardRequest;
    if (typeof trusted.effectiveCwd !== 'string') {
      throw new Error('Daemon tool guard requires trusted workspace context.');
    }
    const builtInDecision = await evaluateBuiltInGuard(trusted);
    if (!builtInDecision.allowed || !externalGuard) return builtInDecision;
    if (trusted.promptId === undefined) {
      // Context-less shell checks carry only the built-in policy; the
      // external provider is contracted to a live prompt.
      return { allowed: false, reason: PROMPTLESS_PROVIDER_DENIAL };
    }
    if (EXTERNAL_GUARD_UNSUPPORTED_TOOLS.has(request.toolName)) {
      return {
        allowed: false,
        reason:
          'Managed external tool guard v1 does not support nested or delegated agent execution.',
      };
    }
    return externalGuard(request);
  };
}
