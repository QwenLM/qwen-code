/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { getTurnSkillSourcePath } from '../skills/turn-skill-snapshot.js';
import {
  parseRules,
  parseRule,
  matchesRule,
  hasAmbiguousMcpGrant,
  resolveToolName,
  splitCompoundCommand,
  splitCompoundCommandSegments,
  SHELL_TOOL_NAMES,
  toolMatchesRuleToolName,
  warnDroppedPermissionRule,
} from './rule-parser.js';
import type { McpToolIdentity, PathMatchContext } from './rule-parser.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { extractShellOperationsAcrossCommand } from './shell-semantics.js';
import type { ShellOperation } from './shell-semantics.js';
import {
  isShellCommandReadOnlyAST,
  isShellCommandReadOnlyASTInDirectory,
} from '../utils/shellAstParser.js';
import {
  getShellConfiguration,
  normalizeMonitorCommand,
  stripShellWrapper,
} from '../utils/shell-utils.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  findDangerousAllowRules,
  isDangerousAllowRule,
} from './dangerousRules.js';
import { ToolNames } from '../tools/tool-names.js';
import { ToolMode } from '../tools/code-mode.js';
import type {
  PermissionCheckContext,
  PermissionDecision,
  PermissionRule,
  PermissionRuleSet,
  RuleType,
  RuleWithSource,
  RuleScope,
} from './types.js';

const debugLogger = createDebugLogger('PERMISSIONS');

/**
 * How a tool participates in the registry for this session.
 *
 * - `registered`: fully registered; its schema is sent in the eager model
 *   request.
 * - `deferred`: registered but hidden from the eager model request — the
 *   same treatment `shouldDefer` tools get. The tool stays listed in
 *   `/tools`, discoverable via ToolSearch, callable through ToolCall, and a call to it
 *   goes through the normal approval flow. This is what happens to
 *   built-in tools not named in an active `settings.tools.eager`
 *   allowlist: their schemas stay out of the eager request (#9827) without
 *   the tools silently disappearing from the session (#10075).
 * - `disabled`: not registered at all (whole-tool deny rule, or unlisted in
 *   the legacy `coreTools` allowlist).
 */
export type ToolRegistrationStatus = 'registered' | 'deferred' | 'disabled';

/**
 * Numeric priority for each PermissionDecision.
 * Higher number = more restrictive. Used to combine decisions by taking
 * the most restrictive result across base rules + virtual shell operations.
 */
const DECISION_PRIORITY: Readonly<Record<PermissionDecision, number>> = {
  deny: 3,
  ask: 2,
  default: 1,
  allow: 0,
};

const VIRTUAL_SHELL_OP_TOOL_SET: Record<ShellOperation['virtualTool'], true> = {
  read_file: true,
  list_directory: true,
  edit: true,
  write_file: true,
  web_fetch: true,
  grep_search: true,
};

const VIRTUAL_SHELL_OP_TOOLS = Object.keys(VIRTUAL_SHELL_OP_TOOL_SET) as Array<
  ShellOperation['virtualTool']
>;

// Only standard identifier-like delimiters participate in heredoc partitioning;
// anything containing spaces, metacharacters, or quotes falls back to the
// conservative splitter.
const SAFE_HEREDOC_DELIMITER = /^[A-Za-z0-9_.-]+$/;

interface ParsedHeredocDelimiter {
  delimiter: string;
  stripTabs: boolean;
  nextPos: number;
}

interface HeredocBodyEntry {
  /** Possible effective cwds (relative to invocation cwd) when this body runs. */
  cwds: string[];
  cwdUnknown: boolean;
  body: string;
}

interface PartitionedBashHeredocs {
  outerChunks: string[];
  bodies: HeredocBodyEntry[];
  postHeredocOuterEntries: HeredocBodyEntry[];
  lastHeredocChunkIndex: number;
}

interface CommandRulePartition {
  outerCommands: string[];
  heredocBodies: HeredocBodyEntry[];
  postHeredocOuterEntries: HeredocBodyEntry[];
  /** True when the strict allowlist partitioner separated quoted heredocs. */
  hasHeredoc: boolean;
}

interface OuterCwdState {
  baseCwd: string;
  cwds: Set<string>;
  activeCwds: Set<string>;
  cwdUnknown: boolean;
}

const MAX_TRACKED_POSSIBLE_CWDS = 32;
const MAX_PROJECTED_VIRTUAL_OPS = 1024;
const MAX_NEWEST_CWD_PROJECTION_OPS = 256;
const MAX_HEREDOC_VIRTUAL_OP_PATH_DEPTH = 64;
const MAX_OUTER_WRAPPER_UNWRAP_DEPTH = 4;
const MAX_HEREDOC_ANALYSIS_CACHE_ENTRIES = 2;
const SYNTHETIC_DYNAMIC_CD = 'cd "$__QWEN_DYNAMIC_CD__"';

interface HeredocAnalysisCacheEntry {
  partition: CommandRulePartition;
  restrictiveSegments?: string[];
  bodyVirtualOpsByBaselineCwd: Map<string, ShellOperation[]>;
}

const OUTER_CWD_OPAQUE_SHELLS = new Set([
  'bash',
  'sh',
  'zsh',
  'ksh',
  'dash',
  'ash',
  'mksh',
  'fish',
  'csh',
  'tcsh',
]);

const OUTER_WRAPPER_LAUNCHERS = new Set([
  'command',
  'builtin',
  'time',
  'nohup',
  'nice',
  'timeout',
  'stdbuf',
  'setsid',
  'sudo',
  'doas',
  'ionice',
  'taskset',
  'flock',
  'unshare',
  'prlimit',
  'chrt',
  'setarch',
  'bwrap',
  'xargs',
  'strace',
  'ltrace',
  'script',
  'nsenter',
]);

const ENV_SAFE_FLAGS = new Set(['-i', '--ignore-environment', '-0', '--null']);

interface OuterWordToken {
  unquoted: string;
  isEnvAssignment: boolean;
}

function isDollarQuoteStart(
  text: string,
  idx: number,
  quote: "'" | '"',
): boolean {
  if (text[idx] !== '$' || text[idx + 1] !== quote) return false;
  let k = idx;
  let dollars = 0;
  while (k >= 0 && text[k] === '$') {
    dollars++;
    k--;
  }
  let slashes = 0;
  while (k >= 0 && text[k] === '\\') {
    slashes++;
    k--;
  }
  if (slashes % 2 === 1) {
    dollars--;
  }
  return dollars % 2 === 1;
}

function isAnsiCQuoteStart(text: string, idx: number): boolean {
  return isDollarQuoteStart(text, idx, "'");
}

function tokenizeOuterSegmentWords(segment: string): OuterWordToken[] {
  const words: OuterWordToken[] = [];
  let pos = 0;
  while (pos < segment.length) {
    while (
      pos < segment.length &&
      (segment[pos] === ' ' || segment[pos] === '\t')
    ) {
      pos++;
    }
    if (pos >= segment.length) break;

    const redirMatch = /^(?:\d+)?(?:<<<|<<-?|>>|>&|<&|<>|>\||&>>|&>|[<>])/.exec(
      segment.slice(pos),
    );
    if (redirMatch) {
      const op = redirMatch[0];
      pos += op.length;
      while (
        pos < segment.length &&
        (segment[pos] === ' ' || segment[pos] === '\t')
      ) {
        pos++;
      }
      if ((op.endsWith('>&') || op.endsWith('<&')) && segment[pos] === '-') {
        pos++;
        continue;
      }
      let q: "'" | '"' | "$'" | null = null;
      while (pos < segment.length) {
        const c = segment[pos]!;
        if (q) {
          if (q === "$'") {
            if (c === '\\' && pos + 1 < segment.length) {
              pos += 2;
              continue;
            }
            if (c === "'") q = null;
            pos++;
          } else if (c === q) {
            q = null;
            pos++;
          } else if (q === '"' && c === '\\' && pos + 1 < segment.length) {
            pos += 2;
          } else {
            pos++;
          }
        } else if (isAnsiCQuoteStart(segment, pos)) {
          q = "$'";
          pos += 2;
        } else if (c === '\\' && pos + 1 < segment.length) {
          pos += 2;
        } else if (c === "'" || c === '"') {
          q = c;
          pos++;
        } else if (' \t<>&'.includes(c)) {
          break;
        } else {
          pos++;
        }
      }
      continue;
    }

    const wordStart = pos;
    let unquoted = '';
    let unquotedEqPos = -1;
    let sawQuoteOrEscapeBeforeEq = false;
    let q: "'" | '"' | "$'" | null = null;
    while (pos < segment.length) {
      const c = segment[pos]!;
      if (q) {
        if (q === "$'") {
          if (c === '\\' && pos + 1 < segment.length) {
            unquoted += segment[pos + 1]!;
            pos += 2;
            continue;
          }
          if (c === "'") {
            q = null;
          } else {
            unquoted += c;
          }
          pos++;
        } else if (c === q) {
          q = null;
          pos++;
        } else if (q === '"' && c === '\\' && pos + 1 < segment.length) {
          unquoted += segment[pos + 1]!;
          pos += 2;
        } else {
          unquoted += c;
          pos++;
        }
      } else if (isAnsiCQuoteStart(segment, pos)) {
        if (unquotedEqPos === -1) sawQuoteOrEscapeBeforeEq = true;
        q = "$'";
        pos += 2;
      } else if (isDollarQuoteStart(segment, pos, '"')) {
        if (unquotedEqPos === -1) sawQuoteOrEscapeBeforeEq = true;
        q = '"';
        pos += 2;
      } else if (c === '\\' && pos + 1 < segment.length) {
        if (unquotedEqPos === -1) sawQuoteOrEscapeBeforeEq = true;
        unquoted += segment[pos + 1]!;
        pos += 2;
      } else if (c === "'" || c === '"') {
        if (unquotedEqPos === -1) sawQuoteOrEscapeBeforeEq = true;
        q = c;
        pos++;
      } else if (' \t<>&'.includes(c)) {
        break;
      } else {
        if (c === '=' && unquotedEqPos === -1) {
          unquotedEqPos = unquoted.length;
        }
        unquoted += c;
        pos++;
      }
    }
    if (pos === wordStart) break;
    const isEnvAssignment =
      !sawQuoteOrEscapeBeforeEq &&
      unquotedEqPos > 0 &&
      /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?$/.test(
        unquoted.slice(0, unquotedEqPos),
      );
    words.push({ unquoted, isEnvAssignment });
  }
  return words;
}

function countShellOptionOperands(flag: string): number {
  let count = 0;
  for (let i = 1; i < flag.length; i++) {
    if (flag[i] === 'o' || flag[i] === 'O') count++;
  }
  return count;
}

function findShellCommandPayload(
  words: readonly OuterWordToken[],
  shellIdx: number,
  visitedOptionIndices?: Set<number>,
  postCPayloadIndex?: Map<number, number>,
): {
  opaque: boolean;
  unwrappedCommand?: string;
} {
  let sawRcFile = false;
  for (let i = shellIdx + 1; i < words.length; i++) {
    if (visitedOptionIndices?.has(i)) break;
    visitedOptionIndices?.add(i);
    const w = words[i]!.unquoted;
    if (w === '--' || w === '-') break;
    if (w === '--rcfile' || w === '--init-file') {
      sawRcFile = true;
      i++;
      continue;
    }
    if (w.startsWith('--rcfile=') || w.startsWith('--init-file=')) {
      sawRcFile = true;
      continue;
    }
    if (w === '--command' || /^-[A-Za-z]*c[A-Za-z]*$/.test(w)) {
      // Skip option operands consumed by every `o`/`O` in the same flag
      // cluster (`-co`, `-oc`, `-cO`, `-coo`), then skip any subsequent shell
      // flags (including `-lo pipefail`) and `--` / `-` before the payload.
      // Memoize `p -> finalP` in `postCPayloadIndex` (separate from
      // `visitedOptionIndices`) so `nice (bash -c -o )*N` stays O(N).
      let p = i + 1;
      if (w !== '--command') {
        p += countShellOptionOperands(w);
      }
      const visitedP: number[] = [];
      while (p < words.length) {
        const memo = postCPayloadIndex?.get(p);
        if (memo !== undefined) {
          p = memo;
          break;
        }
        if (postCPayloadIndex) {
          visitedP.push(p);
        }
        const next = words[p]!.unquoted;
        if (next === '--' || next === '-') {
          p++;
          break;
        }
        if (/^[+-][A-Za-z]+$/.test(next)) {
          p += 1 + countShellOptionOperands(next);
          continue;
        }
        break;
      }
      if (postCPayloadIndex) {
        for (const vp of visitedP) {
          postCPayloadIndex.set(vp, p);
        }
      }
      return {
        opaque: true,
        unwrappedCommand: p < words.length ? words[p]!.unquoted : undefined,
      };
    }
    if (/^[+-][A-Za-z]+$/.test(w)) {
      i += countShellOptionOperands(w);
      continue;
    }
    if (w.startsWith('-') || w.startsWith('+')) {
      continue;
    }
    // First non-flag positional argument is a script path (`bash script.sh -c`),
    // so subsequent `-c` flags belong to the script, not to the shell.
    break;
  }
  return sawRcFile ? { opaque: true } : { opaque: false };
}

function analyzeOuterWrapper(segment: string): {
  opaque: boolean;
  unwrappedCommands?: string[];
} {
  const words = tokenizeOuterSegmentWords(segment);
  let idx = 0;
  while (idx < words.length && words[idx]!.isEnvAssignment) {
    idx++;
  }
  if (idx >= words.length) return { opaque: false };

  const base0 = words[idx]!.unquoted.split('/').pop();
  if (!base0) return { opaque: false };

  if (
    base0 === 'eval' ||
    base0 === 'chroot' ||
    base0 === 'source' ||
    base0 === '.'
  ) {
    return { opaque: true };
  }

  if (base0 === 'exec') {
    let i = idx + 1;
    while (i < words.length) {
      const w = words[i]!.unquoted;
      if (w === '--') {
        i++;
        break;
      }
      if (/^-[cl]*a$/.test(w)) {
        i += 2;
        continue;
      }
      if (w.startsWith('-')) {
        i++;
        continue;
      }
      break;
    }
    if (i < words.length) {
      const execBase = words[i]!.unquoted.split('/').pop();
      if (execBase && OUTER_CWD_OPAQUE_SHELLS.has(execBase)) {
        const shellInfo = findShellCommandPayload(words, i);
        if (shellInfo.opaque) {
          return {
            opaque: true,
            unwrappedCommands: shellInfo.unwrappedCommand
              ? [shellInfo.unwrappedCommand]
              : undefined,
          };
        }
      }
    }
    return { opaque: true };
  }

  if (OUTER_CWD_OPAQUE_SHELLS.has(base0)) {
    const shellInfo = findShellCommandPayload(words, idx);
    return {
      opaque: shellInfo.opaque,
      unwrappedCommands: shellInfo.unwrappedCommand
        ? [shellInfo.unwrappedCommand]
        : undefined,
    };
  }

  if (base0 === 'env') {
    // Fail closed on any `env` flag outside the tiny harmless allowlist
    // (`-i`, `--ignore-environment`, `-0`, `--null`), or on any nested
    // wrapper/shell in the remaining tokens — immune to GNU getopt short-flag
    // clusters (`-iu`, `-iC`), `--ch`/`--sp` abbreviations, `env -`, and
    // arbitrarily deep launcher chains.
    let i = idx + 1;
    let sawOptionEnd = false;
    while (i < words.length) {
      const w = words[i]!.unquoted;
      if (!sawOptionEnd && w === '--') {
        sawOptionEnd = true;
        i++;
        continue;
      }
      if (!sawOptionEnd && w.startsWith('-')) {
        if (!ENV_SAFE_FLAGS.has(w)) {
          return { opaque: true };
        }
        i++;
        continue;
      }
      // GNU `env` treats every argument containing `=` (including quoted
      // `'FOO=1'`, `1=2`, and `FOO+=1`) as an environment assignment.
      if (w.includes('=')) {
        i++;
        continue;
      }
      break;
    }
    if (i >= words.length) return { opaque: false };
    const nextBase = words[i]!.unquoted.split('/').pop();
    if (!nextBase) return { opaque: false };
    if (OUTER_CWD_OPAQUE_SHELLS.has(nextBase)) {
      const shellInfo = findShellCommandPayload(words, i);
      return {
        opaque: shellInfo.opaque,
        unwrappedCommands: shellInfo.unwrappedCommand
          ? [shellInfo.unwrappedCommand]
          : undefined,
      };
    }
    if (
      nextBase === 'env' ||
      nextBase === 'eval' ||
      nextBase === 'exec' ||
      nextBase === 'chroot' ||
      nextBase === 'source' ||
      nextBase === '.' ||
      nextBase === 'cd' ||
      nextBase === 'pushd' ||
      nextBase === 'popd' ||
      OUTER_WRAPPER_LAUNCHERS.has(nextBase)
    ) {
      return { opaque: true };
    }
    return { opaque: false };
  }

  if (OUTER_WRAPPER_LAUNCHERS.has(base0)) {
    // Structural fail-closed scan over all tokens after a launcher: accumulate
    // `opaque` and EVERY candidate unwrapped command rather than returning
    // early on a fake operand named `bash` or `nice` (`strace -o bash -c bash
    // -c ...`, `flock nice -c ...`), while keeping `visitedOptionIndices` so
    // `nice bash -o bash -o ...` remains strictly O(N).
    const canInvokeShellBuiltin =
      base0 === 'time' || base0 === 'command' || base0 === 'builtin';
    let opaque = false;
    const unwrappedCommands = new Set<string>();
    const visitedOptionIndices = new Set<number>();
    const postCPayloadIndex = new Map<number, number>();
    for (let i = idx + 1; i < words.length; i++) {
      const w = words[i]!.unquoted;
      if (w === '--') {
        continue;
      }
      if (w.startsWith('-')) {
        // `flock -- <lockfile> -c <cmd>` accepts `-c` / `--command` after `--`;
        // exclude `--close` (`--cl*`) by requiring `--com*` for `flock`.
        if (base0 === 'flock') {
          if (/^--com[a-z]*$/.test(w)) {
            opaque = true;
            if (i + 1 < words.length) {
              unwrappedCommands.add(words[i + 1]!.unquoted);
            }
            continue;
          }
          const longCmdEq = /^--com[a-z]*=([\s\S]*)$/.exec(w);
          if (longCmdEq) {
            opaque = true;
            unwrappedCommands.add(longCmdEq[1]!);
            continue;
          }
          const shortCmdMatch = /^-[A-Za-z]*?c([\s\S]*)$/.exec(w);
          if (shortCmdMatch) {
            const attached = shortCmdMatch[1]!;
            opaque = true;
            if (attached.length > 0) {
              unwrappedCommands.add(attached);
            } else if (i + 1 < words.length) {
              unwrappedCommands.add(words[i + 1]!.unquoted);
            }
            continue;
          }
        }
        if (
          (base0 === 'sudo' || base0 === 'doas') &&
          (w.startsWith('--ch') || (!w.startsWith('--') && w.includes('D')))
        ) {
          opaque = true;
        }
        if (
          (base0 === 'bwrap' || base0 === 'nsenter') &&
          (w.startsWith('--ch') ||
            (base0 === 'nsenter' &&
              (w.startsWith('--w') ||
                (!w.startsWith('--') && (w.includes('w') || w.includes('W'))))))
        ) {
          opaque = true;
        }
        if (base0 === 'script') {
          if (/^--c[a-z]*$/.test(w)) {
            opaque = true;
            if (i + 1 < words.length) {
              unwrappedCommands.add(words[i + 1]!.unquoted);
            }
            continue;
          }
          const longCmdEq = /^--c[a-z]*=([\s\S]*)$/.exec(w);
          if (longCmdEq) {
            opaque = true;
            unwrappedCommands.add(longCmdEq[1]!);
            continue;
          }
          const shortCmdMatch = /^-[A-Za-z]*?c([\s\S]*)$/.exec(w);
          if (shortCmdMatch) {
            const attached = shortCmdMatch[1]!;
            opaque = true;
            if (attached.length > 0) {
              unwrappedCommands.add(attached);
            } else if (i + 1 < words.length) {
              unwrappedCommands.add(words[i + 1]!.unquoted);
            }
            continue;
          }
        }
        continue;
      }
      const b = w.split('/').pop();
      if (!b) continue;
      if (OUTER_CWD_OPAQUE_SHELLS.has(b)) {
        const shellInfo = findShellCommandPayload(
          words,
          i,
          visitedOptionIndices,
          postCPayloadIndex,
        );
        if (shellInfo.opaque) {
          opaque = true;
          if (shellInfo.unwrappedCommand) {
            unwrappedCommands.add(shellInfo.unwrappedCommand);
          }
        }
      }
      if (
        b === 'env' ||
        b === 'eval' ||
        b === 'exec' ||
        b === 'chroot' ||
        (canInvokeShellBuiltin &&
          !w.includes('/') &&
          (b === 'cd' ||
            b === 'pushd' ||
            b === 'popd' ||
            b === 'source' ||
            b === '.')) ||
        (OUTER_WRAPPER_LAUNCHERS.has(b) &&
          b !== 'time' &&
          b !== 'command' &&
          b !== 'builtin')
      ) {
        opaque = true;
      }
    }
    return opaque
      ? {
          opaque: true,
          unwrappedCommands:
            unwrappedCommands.size > 0 ? [...unwrappedCommands] : undefined,
        }
      : { opaque: false };
  }

  return { opaque: false };
}

/**
 * Parse a `cd`, `pushd`, or `popd` command on an outer chunk (or a body
 * segment). Strips redirections (`cd . <<'A'`) so `<<` never leaks into
 * subsequent body analysis.
 */
function parseStrictOuterCdSegment(
  segment: string,
):
  | { kind: 'not-cd' }
  | { kind: 'static'; target: string }
  | { kind: 'dynamic' } {
  const rest = segment.trimStart();
  if (/^popd(?:\s|$|[<>]|&>)/.test(rest)) {
    return { kind: 'dynamic' };
  }
  const headMatch = /^(cd|pushd)(?:\s|$|[<>]|&>)/.exec(rest);
  if (!headMatch) {
    return { kind: 'not-cd' };
  }
  const isPushd = headMatch[1] === 'pushd';

  let pos = headMatch[1]!.length;
  const args: string[] = [];
  let sawEndOfOptions = false;
  while (pos < rest.length) {
    while (pos < rest.length && (rest[pos] === ' ' || rest[pos] === '\t')) {
      pos++;
    }
    if (pos >= rest.length) break;

    const redirMatch = /^(?:\d+)?(?:<<<|<<-?|>>|>&|<&|<>|>\||&>>|&>|[<>])/.exec(
      rest.slice(pos),
    );
    if (redirMatch) {
      const op = redirMatch[0];
      pos += op.length;
      while (pos < rest.length && (rest[pos] === ' ' || rest[pos] === '\t')) {
        pos++;
      }
      // In Bash, `>&-` and `<&-` close the fd at the single `-` token, so a
      // following word attached directly (`2>&-.qwen`) is the next argument.
      if ((op.endsWith('>&') || op.endsWith('<&')) && rest[pos] === '-') {
        pos++;
        continue;
      }
      let q: "'" | '"' | "$'" | null = null;
      while (pos < rest.length) {
        const c = rest[pos]!;
        if (q) {
          if (q === "$'") {
            if (c === '\\' && pos + 1 < rest.length) {
              pos += 2;
              continue;
            }
            if (c === "'") q = null;
            pos++;
          } else if (c === q) {
            q = null;
            pos++;
          } else if (q === '"' && c === '\\' && pos + 1 < rest.length) {
            pos += 2;
          } else {
            pos++;
          }
        } else if (isAnsiCQuoteStart(rest, pos)) {
          q = "$'";
          pos += 2;
        } else if (c === '\\' && pos + 1 < rest.length) {
          pos += 2;
        } else if (c === "'" || c === '"') {
          q = c;
          pos++;
        } else if (' \t<>&'.includes(c)) {
          break;
        } else {
          pos++;
        }
      }
      continue;
    }

    const wordStart = pos;
    let unquoted = '';
    let hasDynamicSyntax = false;
    let q: "'" | '"' | null = null;
    while (pos < rest.length) {
      const c = rest[pos]!;
      if (q) {
        if (c === q) {
          q = null;
        } else {
          if (q === '"' && (c === '$' || c === '`' || c === '\\')) {
            hasDynamicSyntax = true;
          }
          unquoted += c;
        }
        pos++;
      } else if (c === "'" || c === '"') {
        q = c;
        pos++;
      } else if (' \t<>&'.includes(c)) {
        break;
      } else {
        if (
          c === '$' ||
          c === '*' ||
          c === '?' ||
          c === '`' ||
          c === '[' ||
          c === '{' ||
          c === '}' ||
          c === '\\'
        ) {
          hasDynamicSyntax = true;
        }
        unquoted += c;
        pos++;
      }
    }
    if (pos === wordStart) break;
    if (hasDynamicSyntax) return { kind: 'dynamic' };
    if (!sawEndOfOptions && unquoted === '--') {
      sawEndOfOptions = true;
      continue;
    }
    if (isPushd) {
      if (!sawEndOfOptions && unquoted === '-n') {
        // `pushd -n` modifies the directory stack without changing cwd.
        return { kind: 'not-cd' };
      }
      if (!sawEndOfOptions && /^[+-]\d+$/.test(unquoted)) {
        return { kind: 'dynamic' };
      }
    } else if (!sawEndOfOptions && /^-[PLe@]+$/.test(unquoted)) {
      continue;
    }
    args.push(unquoted);
  }

  if (args.length === 0) return { kind: 'dynamic' };
  const target = args[0]!;
  if (
    target === '-' ||
    target.startsWith('~') ||
    !target ||
    (isPushd && /^[+-]\d+$/.test(target))
  ) {
    return { kind: 'dynamic' };
  }
  return { kind: 'static', target };
}

function addResolvedCwdToState(state: OuterCwdState, resolved: string): void {
  if (state.cwds.has(resolved)) return;
  if (state.cwds.size >= MAX_TRACKED_POSSIBLE_CWDS) {
    state.cwdUnknown = true;
    const iter = state.cwds.values();
    iter.next();
    const evict = iter.next().value;
    if (evict !== undefined) state.cwds.delete(evict);
  }
  state.cwds.add(resolved);
}

function applyParsedCdToState(
  state: OuterCwdState,
  parsed:
    | { kind: 'not-cd' }
    | { kind: 'static'; target: string }
    | { kind: 'dynamic' },
  terminator: string | undefined,
  inOrChain: boolean,
  skipSubshellPipe: boolean,
): void {
  if (parsed.kind === 'not-cd') {
    if (!skipSubshellPipe || terminator !== '&&') {
      state.activeCwds = new Set(state.cwds);
    }
    return;
  }
  if (parsed.kind === 'dynamic') {
    state.cwdUnknown = true;
    state.activeCwds = new Set(state.cwds);
    return;
  }

  // Resolve against active cwds along `&&` chains (linear N+1 instead of
  // combinatorial 2^N), while preserving earlier active cwds when inside an
  // `||` chain (`A || cd /tmp && cd .qwen`) and resetting to all monotonic
  // cwds at `;` / `||` / `\n`.
  const current = skipSubshellPipe ? [...state.activeCwds] : [...state.cwds];
  const newest = current[current.length - 1] ?? state.baseCwd;
  const middle = current.filter((c) => c !== state.baseCwd && c !== newest);
  const bases =
    newest === state.baseCwd
      ? [state.baseCwd]
      : [
          ...middle,
          ...(current.includes(state.baseCwd) ? [state.baseCwd] : []),
          newest,
        ];
  const nextActive = new Set<string>();
  for (const base of bases) {
    const resolved = path.resolve(base, parsed.target);
    addResolvedCwdToState(state, resolved);
    nextActive.add(resolved);
  }
  if (skipSubshellPipe && terminator === '&&') {
    if (inOrChain) {
      for (const c of nextActive) {
        if (state.activeCwds.has(c)) continue;
        if (state.activeCwds.size >= MAX_TRACKED_POSSIBLE_CWDS) {
          state.cwdUnknown = true;
          state.activeCwds = new Set(state.cwds);
          break;
        }
        state.activeCwds.add(c);
      }
    } else {
      state.activeCwds = nextActive;
    }
  } else {
    state.activeCwds = new Set(state.cwds);
  }
}

/**
 * Monotonically union any static/dynamic `cd`/`pushd`/`popd` targets (or shell
 * wrappers carrying a `-c` command string / `env -C` / `eval` / `exec`) found
 * in a strict outer chunk into `state`. Never erases the invocation cwd or
 * earlier `cd` targets, so failed, conditional, or piped directory changes
 * cannot hide a protected path.
 */
function advanceStrictOuterCwdState(
  state: OuterCwdState,
  outerChunk: string,
  depth = 0,
): void {
  if (!outerChunk.trim()) return;
  // When `outerChunk` contains `\` (which `partitionBashHeredocs` only allows
  // inside single quotes, e.g. `'a\'`), `splitCompoundCommandSegments` runs
  // its dual escape-everywhere scan and can produce synthetic `|`/`&`
  // terminators from quoted characters; do not skip `cd` or narrow activeCwds
  // in that case.
  const skipSubshellPipe = !outerChunk.includes('\\');
  let prevTerminator: string | undefined;
  let inOrChain = false;
  for (const { command, terminator } of splitCompoundCommandSegments(
    outerChunk,
  )) {
    const prev = prevTerminator;
    prevTerminator = terminator;
    if (prev === '||') {
      inOrChain = true;
    } else if (prev === ';' || prev === '\n' || prev === '&') {
      inOrChain = false;
    }
    const trimmed = command.trim();

    // Handle direct `cd` / `pushd` / `popd` (including `command cd`,
    // `builtin cd`, `FOO=1 cd`, `</dev/null cd`) BEFORE `analyzeOuterWrapper`
    // so `command cd .qwen` resolves to static `.qwen` (`deny`) rather than
    // opaque `cwdUnknown` (`ask`). For pipeline-RHS `cd` (`true | cd X`),
    // union into `activeCwds` without erasing the outer cwd so both normal
    // pipelines and `shopt -s lastpipe` stay covered.
    const inspected = inspectBodyCdSegment(command);
    if (inspected.isCd && inspected.canonical) {
      const isPipeRhs = prev === '|' || prev === '|&';
      const isPipeLhsOrBg =
        terminator === '&' || terminator === '|' || terminator === '|&';
      if (skipSubshellPipe && isPipeLhsOrBg) {
        state.activeCwds = new Set(state.cwds);
        continue;
      }
      applyParsedCdToState(
        state,
        parseStrictOuterCdSegment(inspected.canonical),
        terminator,
        inOrChain || isPipeRhs,
        skipSubshellPipe,
      );
      continue;
    }

    // Wrappers (`bash -c`, `env -C`, `timeout ... bash -c`, `eval`, `exec`)
    // change the cwd of the heredoc-consuming subprocess itself, even inside a
    // pipeline (`true | bash -c ...`, `cat <<'EOF' | env -C ...`) or background
    // (`... & wait`), so inspect them BEFORE skipping subshell pipes.
    const wrapperInfo = analyzeOuterWrapper(trimmed);
    if (wrapperInfo.opaque) {
      state.cwdUnknown = true;
      if (
        wrapperInfo.unwrappedCommands &&
        depth < MAX_OUTER_WRAPPER_UNWRAP_DEPTH
      ) {
        for (const unwrappedCmd of wrapperInfo.unwrappedCommands) {
          advanceStrictOuterCwdState(state, unwrappedCmd, depth + 1);
        }
      }
      if (!skipSubshellPipe || terminator !== '&&') {
        state.activeCwds = new Set(state.cwds);
      }
      continue;
    }
    const unwrapped = stripShellWrapper(trimmed);
    if (unwrapped !== trimmed) {
      state.cwdUnknown = true;
      if (depth < MAX_OUTER_WRAPPER_UNWRAP_DEPTH) {
        advanceStrictOuterCwdState(state, unwrapped, depth + 1);
      }
      if (!skipSubshellPipe || terminator !== '&&') {
        state.activeCwds = new Set(state.cwds);
      }
      continue;
    }

    if (
      skipSubshellPipe &&
      (terminator === '&' ||
        terminator === '|' ||
        terminator === '|&' ||
        prev === '|' ||
        prev === '|&')
    ) {
      if (terminator !== '&&') {
        state.activeCwds = new Set(state.cwds);
      }
      continue;
    }

    applyParsedCdToState(
      state,
      parseStrictOuterCdSegment(command),
      terminator,
      inOrChain,
      skipSubshellPipe,
    );
  }
}

function parseHeredocDelimiter(
  command: string,
  startPos: number,
): ParsedHeredocDelimiter | null {
  let pos = startPos;
  let stripTabs = false;
  if (command[pos] === '-') {
    stripTabs = true;
    pos++;
  }
  while (
    pos < command.length &&
    (command[pos] === ' ' || command[pos] === '\t')
  ) {
    pos++;
  }
  if (pos >= command.length || command[pos] === '\n') {
    return null;
  }

  // Only partition quoted/escaped delimiters (`<<'EOF'`, `<<"EOF"`, `<<\EOF`,
  // and their `<<-` forms), whose bodies Bash treats as completely inert
  // literals. Unquoted heredocs (`<<EOF`) execute parameter/command expansion
  // in the shell and must stay on the conservative splitter.
  let delimiter: string;
  const first = command[pos]!;
  if (first === "'" || first === '"') {
    const start = pos + 1;
    let p = start;
    while (p < command.length && command[p] !== first && command[p] !== '\n') {
      p++;
    }
    if (p >= command.length || command[p] !== first) {
      return null;
    }
    delimiter = command.slice(start, p);
    pos = p + 1;
  } else if (first === '\\') {
    pos++;
    const wordStart = pos;
    while (
      pos < command.length &&
      command[pos] !== '\n' &&
      !' \t;&|<>'.includes(command[pos]!)
    ) {
      pos++;
    }
    delimiter = command.slice(wordStart, pos);
  } else {
    return null;
  }

  if (
    pos < command.length &&
    command[pos] !== '\n' &&
    !' \t;&|<>'.includes(command[pos]!)
  ) {
    return null;
  }
  if (!SAFE_HEREDOC_DELIMITER.test(delimiter)) {
    return null;
  }
  return { delimiter, stripTabs, nextPos: pos };
}

function consumeHeredocBodies(
  command: string,
  startPos: number,
  pending: Array<{ delimiter: string; stripTabs: boolean }>,
  bodies: HeredocBodyEntry[],
  cwdState: OuterCwdState,
): number | null {
  let pos = startPos;
  const cwds = [...cwdState.cwds];
  const cwdUnknown = cwdState.cwdUnknown;
  for (const current of pending) {
    const bodyLines: string[] = [];
    let closed = false;

    while (pos < command.length) {
      const nlIdx = command.indexOf('\n', pos);
      const lineEnd = nlIdx === -1 ? command.length : nlIdx;
      const rawLine = command.slice(pos, lineEnd);
      pos = nlIdx === -1 ? command.length : nlIdx + 1;

      const candidate = current.stripTabs
        ? rawLine.replace(/^\t+/, '')
        : rawLine;

      // Retain every consumed line (including the closing delimiter line) so
      // restrictive rules never lose coverage on any line of the input. Store
      // `candidate` so `<<-` bodies have leading tabs stripped as Bash feeds
      // them to the command's stdin.
      bodyLines.push(candidate);
      if (candidate === current.delimiter) {
        closed = true;
        break;
      }
    }

    if (!closed) {
      return null;
    }
    bodies.push({ cwds, cwdUnknown, body: bodyLines.join('\n') });
  }
  pending.length = 0;
  return pos;
}

const BODY_CWD_HINT_RE =
  /\b(?:cd|pushd|popd|bash|sh|zsh|ksh|dash|ash|mksh|fish|csh|tcsh|env|eval|exec|chroot|source|timeout|nice|nohup|stdbuf|setsid|sudo|doas|ionice|taskset|command|builtin|time|flock|unshare|prlimit|chrt|setarch|bwrap|xargs|strace|ltrace|script|nsenter)\b|(?:^|[\s;&|(]|[<>]&-)\.(?=[\s<>&])/;

function mightContainBodyCwdOrWrapper(text: string): boolean {
  if (BODY_CWD_HINT_RE.test(text)) return true;
  if (text.includes("'") || text.includes('"') || text.includes('\\')) {
    return BODY_CWD_HINT_RE.test(text.replace(/['"\\$]/g, ''));
  }
  return false;
}

function neutralizeHeredocOp(text: string): string {
  // Neutralize standard `<<`, 4+ `<` runs (`<<<<<DELIM`), and escaped
  // `\<<<DELIM` (which `getHeredocDelimiters` parses as `\<` + `<<DELIM`)
  // while leaving unescaped `<<<` here-strings untouched.
  return text.includes('<<')
    ? text.replace(/(?:<{4,}|\\<<<|(?<!<)<<(?!<))[ \t]*/g, ' __')
    : text;
}

function dedupeShellOps(ops: readonly ShellOperation[]): ShellOperation[] {
  if (ops.length <= 1) return [...ops];
  const seen = new Set<string>();
  const unique: ShellOperation[] = [];
  for (const op of ops) {
    const key = `${op.virtualTool}\0${op.filePath ?? ''}\0${op.domain ?? ''}\0${op.cwdUnknown ? 1 : 0}\0${op.pathMayDependOnCwd ? 1 : 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(op);
  }
  return unique;
}

function boundHeredocVirtualOps(
  ops: readonly ShellOperation[],
  baselineCwd: string,
): ShellOperation[] {
  const deduped = dedupeShellOps(ops);
  const bounded: ShellOperation[] = [];
  const collapsedDeepTools = new Set<string>();
  for (const op of deduped) {
    if (op.filePath !== undefined) {
      let depth = 0;
      for (let i = 0; i < op.filePath.length; i++) {
        if (op.filePath[i] === '/' || op.filePath[i] === '\\') {
          depth++;
          if (depth > MAX_HEREDOC_VIRTUAL_OP_PATH_DEPTH) break;
        }
      }
      if (depth > MAX_HEREDOC_VIRTUAL_OP_PATH_DEPTH) {
        if (!collapsedDeepTools.has(op.virtualTool)) {
          collapsedDeepTools.add(op.virtualTool);
          bounded.push({
            ...op,
            filePath: baselineCwd,
            cwdUnknown: true,
            pathMayDependOnCwd: true,
          });
        }
        continue;
      }
    }
    bounded.push(op);
  }
  return bounded;
}

function buildProbeCwd(cwds: readonly string[], cmd: string): string | null {
  let maxDepth = 0;
  for (const c of cwds) {
    let depth = 0;
    for (let i = 0; i < c.length; i++) {
      if (c[i] === '/' || c[i] === '\\') depth++;
    }
    if (depth > maxDepth) maxDepth = depth;
  }
  let dotDotCount = 0;
  if (cmd.includes('..')) {
    let idx = 0;
    while ((idx = cmd.indexOf('..', idx)) !== -1) {
      dotDotCount++;
      idx += 2;
      if (dotDotCount > 512) return null;
    }
  }
  const probeDepth = maxDepth + dotDotCount + 2;
  return `/__qwen_cwd_probe__${'/x'.repeat(probeDepth)}`;
}

function extractOpsAcrossCwds(
  cmd: string,
  baselineCwd: string,
  cwds: readonly string[],
): ShellOperation[] {
  const baseOps = extractShellOperationsAcrossCommand(cmd, baselineCwd);
  if (
    cwds.length <= 1 ||
    baseOps.length === 0 ||
    !baseOps.some((op) => op.filePath !== undefined)
  ) {
    return baseOps;
  }
  // Probe once at a dynamically deep sentinel cwd (`maxCwdDepth + dotDotCount + 2`)
  // so no relative `../` path can clip to `/` unless it clips identically for
  // EVERY candidate cwd. When `probeOps` aligns 1:1 with `baseOps`, deduplicate
  // unique `(virtualTool, rel)` pairs before projecting across `cwds` in O(2)
  // shell walks instead of O(cwds.length) full re-parses.
  const probeCwd = cwds.length > 2 ? buildProbeCwd(cwds, cmd) : null;
  if (probeCwd) {
    const probeOps = extractShellOperationsAcrossCommand(cmd, probeCwd);
    if (
      probeOps.length === baseOps.length &&
      probeOps.every(
        (op, idx) =>
          op.virtualTool === baseOps[idx]!.virtualTool &&
          op.domain === baseOps[idx]!.domain &&
          op.cwdUnknown === baseOps[idx]!.cwdUnknown &&
          op.pathMayDependOnCwd === baseOps[idx]!.pathMayDependOnCwd,
      )
    ) {
      const uniqueRelative: Array<{ baseOp: ShellOperation; rel: string }> = [];
      const seenRel = new Set<string>();
      for (let i = 0; i < baseOps.length; i++) {
        const baseOp = baseOps[i]!;
        const bp = baseOp.filePath;
        const pp = probeOps[i]!.filePath;
        if (bp !== undefined && pp !== undefined && bp !== pp) {
          const rel = path.relative(probeCwd, pp);
          const relKey = `${baseOp.virtualTool}\0${rel}\0${baseOp.cwdUnknown ? 1 : 0}\0${baseOp.pathMayDependOnCwd ? 1 : 0}`;
          if (!seenRel.has(relKey)) {
            seenRel.add(relKey);
            uniqueRelative.push({ baseOp, rel });
          }
        }
      }
      if (uniqueRelative.length === 0) {
        return dedupeShellOps(baseOps);
      }
      const ops: ShellOperation[] = [];
      for (const op of baseOps) {
        ops.push(op);
      }
      const extraCwds = cwds.filter((c) => c !== baselineCwd);
      if (
        uniqueRelative.length * extraCwds.length >
        MAX_PROJECTED_VIRTUAL_OPS
      ) {
        // Project the newest cwd when unique op count is bounded (so explicit
        // deny rules still fire at the final directory), and always emit a
        // per-tool fail-closed `cwdUnknown + pathMayDependOnCwd` marker for
        // remaining candidate cwds to prevent event-loop stalls.
        const newestCwd =
          uniqueRelative.length <= MAX_NEWEST_CWD_PROJECTION_OPS
            ? extraCwds[extraCwds.length - 1]
            : undefined;
        const seenTools = new Set<string>();
        for (const { baseOp, rel } of uniqueRelative) {
          if (newestCwd !== undefined) {
            ops.push({
              ...baseOp,
              filePath: path.resolve(newestCwd, rel),
            });
          }
          if (!seenTools.has(baseOp.virtualTool)) {
            seenTools.add(baseOp.virtualTool);
            ops.push({
              ...baseOp,
              cwdUnknown: true,
              pathMayDependOnCwd: true,
            });
          }
        }
        return dedupeShellOps(ops);
      }
      for (const opCwd of extraCwds) {
        for (const { baseOp, rel } of uniqueRelative) {
          ops.push({
            ...baseOp,
            filePath: path.resolve(opCwd, rel),
          });
        }
      }
      return dedupeShellOps(ops);
    }
  }
  const ops: ShellOperation[] = [];
  for (const op of baseOps) {
    ops.push(op);
  }
  const extraCwds = cwds.filter((c) => c !== baselineCwd);
  const uniqueBaseOps = dedupeShellOps(baseOps);
  if (
    extraCwds.length > 1 &&
    (uniqueBaseOps.length * extraCwds.length > MAX_PROJECTED_VIRTUAL_OPS ||
      cmd.length * extraCwds.length > 256 * 1024)
  ) {
    const newestCwd =
      uniqueBaseOps.length <= MAX_NEWEST_CWD_PROJECTION_OPS
        ? extraCwds[extraCwds.length - 1]
        : undefined;
    if (newestCwd !== undefined) {
      for (const op of extractShellOperationsAcrossCommand(cmd, newestCwd)) {
        ops.push(op);
      }
    }
    const seenTools = new Set<string>();
    for (const baseOp of uniqueBaseOps) {
      if (baseOp.filePath === undefined || seenTools.has(baseOp.virtualTool)) {
        continue;
      }
      seenTools.add(baseOp.virtualTool);
      ops.push({
        ...baseOp,
        cwdUnknown: true,
        pathMayDependOnCwd: true,
      });
    }
    return dedupeShellOps(ops);
  }
  for (const opCwd of extraCwds) {
    for (const op of extractShellOperationsAcrossCommand(cmd, opCwd)) {
      ops.push(op);
    }
  }
  return dedupeShellOps(ops);
}

function stripOuterGrouping(seg: string): string {
  // Linear O(N) two-pointer trim over leading `(`, `{`, `then`, `else`, `do`
  // and trailing `)` / `}` (and `;` immediately before them).
  let start = 0;
  let end = seg.length;
  const isWs = (ch: string): boolean =>
    ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
  while (start < end) {
    const prevStart = start;
    const prevEnd = end;
    while (start < end && isWs(seg[start]!)) start++;
    while (start < end && isWs(seg[end - 1]!)) end--;
    if (start < end && (seg[start] === '(' || seg[start] === '{')) {
      start++;
      while (start < end && isWs(seg[start]!)) start++;
    } else if (
      end - start > 4 &&
      seg.startsWith('then', start) &&
      isWs(seg[start + 4]!)
    ) {
      start += 5;
      while (start < end && isWs(seg[start]!)) start++;
    } else if (
      end - start > 4 &&
      seg.startsWith('else', start) &&
      isWs(seg[start + 4]!)
    ) {
      start += 5;
      while (start < end && isWs(seg[start]!)) start++;
    } else if (
      end - start > 2 &&
      seg.startsWith('do', start) &&
      isWs(seg[start + 2]!)
    ) {
      start += 3;
      while (start < end && isWs(seg[start]!)) start++;
    }
    if (start < end && (seg[end - 1] === ')' || seg[end - 1] === '}')) {
      end--;
      while (start < end && isWs(seg[end - 1]!)) end--;
      if (start < end && seg[end - 1] === ';') {
        end--;
        while (start < end && isWs(seg[end - 1]!)) end--;
      }
    }
    if (start === prevStart && end === prevEnd) break;
  }
  return seg.slice(start, end);
}

function inspectBodyCdSegment(seg: string): {
  isCd: boolean;
  canonical?: string;
  redirectionReplacement?: string | null;
  unrecognizedByShellSemantics?: boolean;
} {
  const inner = stripOuterGrouping(seg);
  let unrecognizedByShellSemantics = inner !== seg.trim();
  let pos = 0;
  while (pos < inner.length) {
    while (pos < inner.length && (inner[pos] === ' ' || inner[pos] === '\t')) {
      pos++;
    }
    if (pos >= inner.length) break;

    const redirMatch = /^(?:\d+)?(?:<<<|<<-?|>>|>&|<&|<>|>\||&>>|&>|[<>])/.exec(
      inner.slice(pos),
    );
    if (redirMatch) {
      unrecognizedByShellSemantics = true;
      const op = redirMatch[0];
      pos += op.length;
      while (
        pos < inner.length &&
        (inner[pos] === ' ' || inner[pos] === '\t')
      ) {
        pos++;
      }
      if ((op.endsWith('>&') || op.endsWith('<&')) && inner[pos] === '-') {
        pos++;
        continue;
      }
      let q: "'" | '"' | "$'" | null = null;
      while (pos < inner.length) {
        const c = inner[pos]!;
        if (q) {
          if (q === "$'") {
            if (c === '\\' && pos + 1 < inner.length) {
              pos += 2;
              continue;
            }
            if (c === "'") q = null;
            pos++;
          } else if (c === q) {
            q = null;
            pos++;
          } else if (q === '"' && c === '\\' && pos + 1 < inner.length) {
            pos += 2;
          } else {
            pos++;
          }
        } else if (isAnsiCQuoteStart(inner, pos)) {
          q = "$'";
          pos += 2;
        } else if (c === '\\' && pos + 1 < inner.length) {
          pos += 2;
        } else if (c === "'" || c === '"') {
          q = c;
          pos++;
        } else if (' \t<>&'.includes(c)) {
          break;
        } else {
          pos++;
        }
      }
      continue;
    }

    const headStart = pos;
    let unquoted = '';
    let unquotedEqPos = -1;
    let sawQuoteOrEscapeBeforeEq = false;
    let q: "'" | '"' | "$'" | null = null;
    while (pos < inner.length) {
      const c = inner[pos]!;
      if (q) {
        if (q === "$'") {
          if (c === '\\' && pos + 1 < inner.length) {
            unquoted += inner[pos + 1]!;
            pos += 2;
            continue;
          }
          if (c === "'") {
            q = null;
          } else {
            unquoted += c;
          }
        } else if (c === q) {
          q = null;
        } else if (q === '"' && c === '\\' && pos + 1 < inner.length) {
          unquoted += inner[pos + 1]!;
          pos += 2;
          continue;
        } else {
          unquoted += c;
        }
        pos++;
      } else if (isAnsiCQuoteStart(inner, pos)) {
        if (unquotedEqPos === -1) sawQuoteOrEscapeBeforeEq = true;
        q = "$'";
        pos += 2;
      } else if (isDollarQuoteStart(inner, pos, '"')) {
        if (unquotedEqPos === -1) sawQuoteOrEscapeBeforeEq = true;
        q = '"';
        pos += 2;
      } else if (c === '\\' && pos + 1 < inner.length) {
        if (unquotedEqPos === -1) sawQuoteOrEscapeBeforeEq = true;
        unquoted += inner[pos + 1]!;
        pos += 2;
      } else if (c === "'" || c === '"') {
        if (unquotedEqPos === -1) sawQuoteOrEscapeBeforeEq = true;
        q = c;
        pos++;
      } else if (' \t<>&'.includes(c)) {
        break;
      } else {
        if (c === '=' && unquotedEqPos === -1) {
          unquotedEqPos = unquoted.length;
        }
        unquoted += c;
        pos++;
      }
    }
    if (pos === headStart) break;
    if (
      !sawQuoteOrEscapeBeforeEq &&
      unquotedEqPos > 0 &&
      /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?$/.test(
        unquoted.slice(0, unquotedEqPos),
      )
    ) {
      unrecognizedByShellSemantics = true;
      continue;
    }
    if (unquoted === 'command' || unquoted === 'builtin') {
      unrecognizedByShellSemantics = true;
      // Skip optional `-p` / `--` flags after `command`/`builtin`.
      while (pos < inner.length) {
        const saved = pos;
        while (
          pos < inner.length &&
          (inner[pos] === ' ' || inner[pos] === '\t')
        ) {
          pos++;
        }
        const flagMatch = /^(?:-p|--)(?=\s|$)/.exec(inner.slice(pos));
        if (!flagMatch) {
          pos = saved;
          break;
        }
        pos += flagMatch[0].length;
        if (flagMatch[0] === '--') break;
      }
      continue;
    }

    if (unquoted === 'cd' || unquoted === 'pushd' || unquoted === 'popd') {
      const tail = inner.slice(pos);
      const hasRedirects = inner.includes('>') || inner.includes('<');
      return {
        isCd: true,
        canonical: `${unquoted}${tail}`,
        redirectionReplacement: hasRedirects
          ? `${inner.slice(0, headStart)}true${tail}`
          : null,
        unrecognizedByShellSemantics:
          unrecognizedByShellSemantics || sawQuoteOrEscapeBeforeEq,
      };
    }
    return { isCd: false };
  }
  return { isCd: false };
}

/**
 * Strip word-start `#` Bash comments across a multi-line script while
 * preserving single/double/`$'...'` quotes (including legitimate multi-line
 * quotes following an inline `# don't` comment).
 */
function stripBashComments(text: string): string {
  if (!text.includes('#')) return text;
  let out = '';
  let segStart = 0;
  let inSingle = false;
  let inAnsiC = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inAnsiC) {
      if (ch === '\\' && i + 1 < text.length) {
        i++;
      } else if (ch === "'") {
        inAnsiC = false;
      }
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (inDouble) {
      if (ch === '\\' && i + 1 < text.length) {
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (ch === '\\' && i + 1 < text.length) {
      i++;
    } else if (isAnsiCQuoteStart(text, i)) {
      inAnsiC = true;
      i++;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '#' && (i === 0 || ' \t\n;&|()'.includes(text[i - 1]!))) {
      out += text.slice(segStart, i);
      while (i < text.length && text[i] !== '\n') {
        i++;
      }
      segStart = i;
    }
  }
  if (segStart === 0) return text;
  return out + text.slice(segStart);
}

function closeUnbalancedLineQuote(line: string): string {
  let inSingle = false;
  let inAnsiC = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inAnsiC) {
      if (ch === '\\' && i + 1 < line.length) {
        i++;
      } else if (ch === "'") {
        inAnsiC = false;
      }
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (inDouble) {
      if (ch === '\\' && i + 1 < line.length) {
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (ch === '\\' && i + 1 < line.length) {
      i++;
    } else if (isAnsiCQuoteStart(line, i)) {
      inAnsiC = true;
      i++;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    }
  }
  if (inSingle) return `${line}'`;
  if (inAnsiC || inDouble) {
    // Count trailing backslashes: an odd count would escape an immediately
    // appended closing quote, so insert a space first (`\ "` / `\ '`).
    let trailingSlashes = 0;
    for (let j = line.length - 1; j >= 0 && line[j] === '\\'; j--) {
      trailingSlashes++;
    }
    const quote = inAnsiC ? "'" : '"';
    return trailingSlashes % 2 === 1 ? `${line} ${quote}` : `${line}${quote}`;
  }
  return line;
}

function hasUnquotedOpenParen(seg: string): boolean {
  let inSingle = false;
  let inAnsiC = false;
  let inDouble = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (inAnsiC) {
      if (ch === '\\' && i + 1 < seg.length) i++;
      else if (ch === "'") inAnsiC = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (inDouble) {
      if (ch === '\\' && i + 1 < seg.length) i++;
      else if ((ch === '$' && seg[i + 1] === '(') || ch === '`') return true;
      else if (ch === '"') inDouble = false;
    } else if (ch === '\\' && i + 1 < seg.length) {
      i++;
    } else if (isAnsiCQuoteStart(seg, i)) {
      inAnsiC = true;
      i++;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '#' && (i === 0 || ' \t\n;&|()'.includes(seg[i - 1]!))) {
      break;
    } else if (ch === '(' || ch === '`') {
      return true;
    }
  }
  return false;
}

function appendMonotonicBodyOps(
  text: string,
  baselineCwd: string,
  effectiveCwds: readonly string[],
  cwdUnknown: boolean,
  ops: ShellOperation[],
): void {
  const scope = (t: string, unknown: boolean): string =>
    unknown ? `${SYNTHETIC_DYNAMIC_CD}\n${t}` : t;

  const bodyCwdState: OuterCwdState = {
    baseCwd: baselineCwd,
    cwds: new Set(effectiveCwds),
    activeCwds: new Set(effectiveCwds),
    cwdUnknown,
  };
  const postCdSegments: string[] = [];
  let sawNonAndCdOrWrapper = false;
  let sawAnyBodyCd = false;
  let andChainBroken = false;
  // Once any unquoted `(` or `"$(` appears, stay monotonically conservative
  // for subsequent `cd`s rather than trying to parse nested Bash `case` /
  // `$(...)` / `${...}` close-paren grammar.
  let sawSubshellOrCmdSubst = false;
  let prevTerminator: string | undefined;
  let inOrChain = false;

  for (const { command: seg, terminator } of splitCompoundCommandSegments(
    text,
  )) {
    const prev = prevTerminator;
    prevTerminator = terminator;
    if (prev === '||') {
      inOrChain = true;
    } else if (prev === ';' || prev === '\n' || prev === '&') {
      inOrChain = false;
    }

    if (!sawSubshellOrCmdSubst && hasUnquotedOpenParen(seg)) {
      sawSubshellOrCmdSubst = true;
    }
    const inSubshellOrPipe =
      prev === '|' || prev === '|&' || sawSubshellOrCmdSubst;

    if (mightContainBodyCwdOrWrapper(seg)) {
      const inspected = inspectBodyCdSegment(seg);
      if (inspected.isCd && inspected.canonical) {
        const isGroupedOrConditional =
          inspected.unrecognizedByShellSemantics ||
          terminator !== '&&' ||
          inOrChain ||
          inSubshellOrPipe;
        sawAnyBodyCd = true;
        if (isGroupedOrConditional) {
          sawNonAndCdOrWrapper = true;
        }
        // Always apply the parsed `cd` so writes INSIDE `(...)` or `lastpipe`
        // still see the new directory; passing `inOrChain || inSubshellOrPipe`
        // unions into `activeCwds` (never erasing outer cwds) while staying
        // bounded by `MAX_TRACKED_POSSIBLE_CWDS`.
        applyParsedCdToState(
          bodyCwdState,
          parseStrictOuterCdSegment(inspected.canonical),
          terminator,
          inOrChain || inSubshellOrPipe,
          true,
        );
        if (inspected.redirectionReplacement) {
          sawNonAndCdOrWrapper = true;
          postCdSegments.push(inspected.redirectionReplacement);
        }
        continue;
      }
      const prevSize = bodyCwdState.cwds.size;
      const prevUnknown = bodyCwdState.cwdUnknown;
      const strippedSeg = stripOuterGrouping(seg);
      const wrapperInfo = analyzeOuterWrapper(strippedSeg);
      advanceStrictOuterCwdState(bodyCwdState, strippedSeg);
      if (wrapperInfo.unwrappedCommands) {
        sawAnyBodyCd = true;
        sawNonAndCdOrWrapper = true;
        for (const unwrappedCmd of wrapperInfo.unwrappedCommands) {
          postCdSegments.push(unwrappedCmd);
        }
      } else if (
        bodyCwdState.cwds.size !== prevSize ||
        bodyCwdState.cwdUnknown !== prevUnknown
      ) {
        sawAnyBodyCd = true;
        sawNonAndCdOrWrapper = true;
      }
    }
    if (terminator && terminator !== '&&') {
      bodyCwdState.activeCwds = new Set(bodyCwdState.cwds);
    }
    if (sawAnyBodyCd) {
      if (andChainBroken) {
        sawNonAndCdOrWrapper = true;
      }
      if (sawNonAndCdOrWrapper) {
        postCdSegments.push(seg);
      }
      if (terminator && terminator !== '&&') {
        andChainBroken = true;
      }
    }
  }
  if (sawNonAndCdOrWrapper && postCdSegments.length > 0) {
    const joined = neutralizeHeredocOp(postCdSegments.join('\n'));
    for (const op of extractOpsAcrossCwds(
      scope(joined, bodyCwdState.cwdUnknown),
      baselineCwd,
      [...bodyCwdState.cwds],
    )) {
      ops.push(op);
    }
  }
}

function extractHeredocBodyVirtualOps(
  heredocBodies: readonly HeredocBodyEntry[],
  baselineCwd: string,
  postHeredocOuterEntries: readonly HeredocBodyEntry[] = [],
): ShellOperation[] {
  const entries: HeredocBodyEntry[] = [...heredocBodies];
  // When a command carries multiple heredoc bodies (e.g. `cat <<"A" && cat <<"B"`),
  // an unclosed quote in body A can pair with a leading quote in body B in
  // `origin/main`'s whole-command split. Add the joined `heredocBodies` (never
  // mixing inert bodies with `postHeredocOuterEntries`) so it receives the full
  // `<<`-neutralization, `#`-stripping, and monotonic-`cd` passes.
  if (heredocBodies.length > 1) {
    const combinedCwds = new Set<string>([baselineCwd]);
    let combinedUnknown = false;
    const joinedBodies: string[] = [];
    for (const entry of heredocBodies) {
      for (const c of entry.cwds) combinedCwds.add(c);
      if (entry.cwdUnknown) combinedUnknown = true;
      joinedBodies.push(entry.body);
    }
    entries.push({
      cwds: [...combinedCwds],
      cwdUnknown: combinedUnknown,
      body: joinedBodies.join('\n'),
    });
  }
  for (const outerEntry of postHeredocOuterEntries) {
    entries.push(outerEntry);
  }
  const ops: ShellOperation[] = [];
  for (const { cwds, cwdUnknown, body } of entries) {
    const commentStripped = stripBashComments(body);
    const hasComments =
      commentStripped !== body && commentStripped.trim() !== '';
    const effectiveCwds = [...new Set<string>([baselineCwd, ...cwds])];
    const scope = (text: string, unknown: boolean): string =>
      unknown ? `${SYNTHETIC_DYNAMIC_CD}\n${text}` : text;

    for (const op of extractOpsAcrossCwds(
      scope(body, cwdUnknown),
      baselineCwd,
      effectiveCwds,
    )) {
      ops.push(op);
    }
    if (hasComments) {
      for (const op of extractOpsAcrossCwds(
        scope(commentStripped, cwdUnknown),
        baselineCwd,
        effectiveCwds,
      )) {
        ops.push(op);
      }
    }

    // `extractShellOperationsAcrossCommand` runs `stripHeredocBodies`, which
    // treats an unquoted `<<` (such as `$(( 1 << 2 ))`, `<<<<<DELIM`, `\<<<`,
    // or a nested heredoc) as a heredoc opener and drops every subsequent line.
    // Re-walk the raw `body` (so `#` inside `"$(echo "a #")"` is never lost to
    // `stripBashComments`) AND `commentStripped` when comments exist.
    if (body.includes('<<')) {
      const rawNoHeredocOp = neutralizeHeredocOp(body);
      if (rawNoHeredocOp !== body) {
        for (const op of extractOpsAcrossCwds(
          scope(rawNoHeredocOp, cwdUnknown),
          baselineCwd,
          effectiveCwds,
        )) {
          ops.push(op);
        }
      }
      if (hasComments && commentStripped.includes('<<')) {
        const strippedNoHeredocOp = neutralizeHeredocOp(commentStripped);
        if (
          strippedNoHeredocOp !== commentStripped &&
          strippedNoHeredocOp !== rawNoHeredocOp
        ) {
          for (const op of extractOpsAcrossCwds(
            scope(strippedNoHeredocOp, cwdUnknown),
            baselineCwd,
            effectiveCwds,
          )) {
            ops.push(op);
          }
        }
      }
    }

    const baseBody = hasComments ? commentStripped : body;

    // `walkCompoundCommand` updates `effectiveCwd` non-monotonically when a
    // body contains `cd /nonexistent || echo {} > settings.json`, `{ cd ...; }`,
    // `'cd' ...`, `c""d ...`, or `</dev/null cd ...`, masking an outer or
    // earlier `cd`. Run on raw `body` (preserving `#` inside `"$(echo "a #")"`)
    // AND on `commentStripped` when comments exist.
    if (mightContainBodyCwdOrWrapper(body)) {
      appendMonotonicBodyOps(body, baselineCwd, effectiveCwds, cwdUnknown, ops);
    }
    if (hasComments && mightContainBodyCwdOrWrapper(commentStripped)) {
      appendMonotonicBodyOps(
        commentStripped,
        baselineCwd,
        effectiveCwds,
        cwdUnknown,
        ops,
      );
    }

    // If a genuinely unclosed quote (not an inline `#` comment, already
    // stripped above) still swallowed newlines in `splitCompoundCommand`,
    // close any unbalanced quote per line and re-walk the recovered text as
    // ONE batch so both correctness and O(1) performance hold on 10k-line prose.
    const bodySegments = splitCompoundCommand(baseBody);
    if (bodySegments.some((seg) => seg.includes('\n'))) {
      const batchLines: string[] = [];
      for (const seg of bodySegments) {
        if (seg.includes('\n')) {
          for (const line of seg.split('\n')) {
            if (!line.trim()) continue;
            batchLines.push(closeUnbalancedLineQuote(line));
          }
        } else {
          batchLines.push(seg);
        }
      }
      if (batchLines.length > 0) {
        const recovered = neutralizeHeredocOp(batchLines.join('\n'));
        for (const op of extractOpsAcrossCwds(
          scope(recovered, cwdUnknown),
          baselineCwd,
          effectiveCwds,
        )) {
          ops.push(op);
        }
        if (mightContainBodyCwdOrWrapper(recovered)) {
          appendMonotonicBodyOps(
            recovered,
            baselineCwd,
            effectiveCwds,
            cwdUnknown,
            ops,
          );
        }
      }
    }
  }
  return boundHeredocVirtualOps(ops, baselineCwd);
}

/**
 * Partition a Bash command into its outer (non-heredoc) chunks and the raw
 * lines of any closed quoted heredocs.
 *
 * Strictly allowlist-based and fail-closed: only parses straightforward outer
 * shell syntax (plain single/double quotes, plain `${VAR}`, word-start `#`
 * comments, pure CRLF line endings, and standard quoted or backslash-escaped
 * identifier heredoc delimiters) and returns `null` on any unquoted heredoc or
 * complex outer construct (mixed LF/CRLF or bare `\r`, `\`, mid-word `#`, `!`,
 * `(`, `)`, `[`, `{`, `}`, backticks, `$'...'`/`$"..."`, `"$[...]"`, non-plain
 * `${...}`, or unclosed quotes / heredocs) so callers fall back to conservative
 * splitting without ever diverging from Bash or hiding a top-level command.
 */
function partitionBashHeredocs(
  command: string,
  baseCwd: string,
): PartitionedBashHeredocs | null {
  if (!command.includes('<<') || !command.includes('\n')) {
    return null;
  }
  let normalized = command;
  if (command.includes('\r')) {
    // Only normalize pure CRLF inputs (every `\n` preceded by `\r`, no bare
    // `\r`). Mixed LF/CRLF can disagree with POSIX Bash delimiter matching
    // (`DELIM\r` does not close `<<'DELIM'`), so mixed inputs fail closed.
    if (/(?:^|[^\r])\n/.test(command)) {
      return null;
    }
    normalized = command.replaceAll('\r\n', '\n');
    if (normalized.includes('\r')) {
      return null;
    }
  }

  const outerParts: string[] = [];
  const bodies: HeredocBodyEntry[] = [];
  const postHeredocOuterEntries: HeredocBodyEntry[] = [];
  const pending: Array<{
    delimiter: string;
    stripTabs: boolean;
  }> = [];

  const cwdState: OuterCwdState = {
    baseCwd,
    cwds: new Set([baseCwd]),
    activeCwds: new Set([baseCwd]),
    cwdUnknown: false,
  };

  let outerBuf = '';
  let segStart = 0;
  let lastHeredocChunkIndex = -1;
  let noMoreHeredocs = false;
  let inSingle = false;
  let inDouble = false;

  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      i++;
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        i++;
        continue;
      }
      if (ch === '\\' || ch === '`') {
        return null;
      }
      if (ch === '$') {
        const next = normalized[i + 1];
        if (next === '(' || next === '[') {
          return null;
        }
        if (next === '{') {
          let p = i + 2;
          while (p < normalized.length && /[A-Za-z0-9_]/.test(normalized[p]!)) {
            p++;
          }
          if (p === i + 2 || normalized[p] !== '}') {
            return null;
          }
          i = p + 1;
          continue;
        }
      }
      i++;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i++;
      continue;
    }
    if (ch === '#') {
      if (i === 0 || ' \t\n;&|'.includes(normalized[i - 1]!)) {
        outerBuf += normalized.slice(segStart, i);
        while (i < normalized.length && normalized[i] !== '\n') {
          i++;
        }
        segStart = i;
        continue;
      }
      return null;
    }
    if (
      ch === '\\' ||
      ch === '`' ||
      ch === '!' ||
      ch === '(' ||
      ch === ')' ||
      ch === '[' ||
      (!noMoreHeredocs && (ch === '{' || ch === '}'))
    ) {
      return null;
    }
    if (ch === '$') {
      const next = normalized[i + 1];
      if (next === '$') {
        // Pair `$$` (shell PID) so `$$'\'` is parsed as `$$` + plain `'...'`,
        // not an ANSI-C `$'...'` opener.
        i += 2;
        continue;
      }
      if (next === "'" || next === '"') {
        return null;
      }
      if (next === '{') {
        let p = i + 2;
        while (p < normalized.length && /[A-Za-z0-9_]/.test(normalized[p]!)) {
          p++;
        }
        if (p === i + 2 || normalized[p] !== '}') {
          return null;
        }
        i = p + 1;
        continue;
      }
      i++;
      continue;
    }

    if (ch === '\n') {
      if (pending.length > 0) {
        lastHeredocChunkIndex = outerParts.length;
        const chunk = outerBuf + normalized.slice(segStart, i);
        outerBuf = '';
        outerParts.push(chunk);
        if (bodies.length > 0 && chunk.trim()) {
          postHeredocOuterEntries.push({
            cwds: [...cwdState.cwds],
            cwdUnknown: cwdState.cwdUnknown,
            body: chunk,
          });
        }
        advanceStrictOuterCwdState(cwdState, chunk);
        const nextPos = consumeHeredocBodies(
          normalized,
          i + 1,
          pending,
          bodies,
          cwdState,
        );
        if (nextPos === null) return null;
        i = nextPos;
        segStart = i;
        if (!normalized.includes('<<', i)) {
          noMoreHeredocs = true;
        }
        continue;
      }
      i++;
      continue;
    }

    if (ch === '<' && normalized[i + 1] === '<') {
      if (normalized[i + 2] === '<') {
        if (normalized[i + 3] === '<') {
          return null;
        }
        i += 3;
        continue;
      }
      const parsed = parseHeredocDelimiter(normalized, i + 2);
      if (!parsed) {
        return null;
      }
      pending.push({
        delimiter: parsed.delimiter,
        stripTabs: parsed.stripTabs,
      });
      i = parsed.nextPos;
      continue;
    }

    i++;
  }

  if (inSingle || inDouble || pending.length > 0 || bodies.length === 0) {
    return null;
  }

  if (segStart < normalized.length || outerBuf.length > 0) {
    const tail = outerBuf + normalized.slice(segStart);
    if (tail.length > 0) {
      outerParts.push(tail);
      if (tail.trim()) {
        postHeredocOuterEntries.push({
          cwds: [...cwdState.cwds],
          cwdUnknown: cwdState.cwdUnknown,
          body: tail,
        });
      }
    }
  }

  return {
    outerChunks: outerParts,
    bodies,
    postHeredocOuterEntries,
    lastHeredocChunkIndex,
  };
}

// Finite set of Bash builtins and reserved words that can mutate parent shell
// state (aliases, options, traps, variables, shell functions, or dispatch
// another builtin) or alter control flow ahead of a heredoc. Ordinary external
// processes (which run in a child process and cannot mutate parent Bash state)
// and pure/tracked builtins (`cd`, `pushd`, `popd`, `echo`, `pwd`, `true`,
// `false`) stay on the heredoc fast path.
const UNSAFE_PRECEDING_HEREDOC_BUILTINS = new Set([
  'alias',
  'unalias',
  'eval',
  'exec',
  'source',
  'builtin',
  'command',
  'enable',
  'shopt',
  'set',
  'unset',
  'export',
  'declare',
  'typeset',
  'local',
  'readonly',
  'trap',
  'read',
  'mapfile',
  'readarray',
  'printf',
  'getopts',
  'let',
  'shift',
  'hash',
  'bind',
  'complete',
  'compgen',
  'compopt',
  'fc',
  'history',
  'umask',
  'ulimit',
  'function',
  'time',
  'coproc',
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'for',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  'select',
  'in',
  'return',
  'exit',
  'break',
  'continue',
  'logout',
  'suspend',
  'bg',
  'fg',
  'jobs',
  'wait',
  'disown',
  'caller',
  'help',
  'type',
  'times',
  'dirs',
  'test',
]);

const SAFE_PRECEDING_COMMAND_HEAD =
  /^([A-Za-z_][A-Za-z0-9_.-]*)(?:\s|[<>]|&>|$)/;

function isSafeCommandBeforeHeredoc(cmd: string): boolean {
  let pos = 0;
  // Skip leading plain I/O redirections (`</dev/null cd .qwen`,
  // `2>/dev/null cd .qwen`, `2>&-cd .qwen`) so redirect-prefixed `cd` stays on
  // the strict heredoc path instead of falling back without outer-`cd`
  // tracking. Never skip `<<<` here-strings, `<<` heredocs, or `VAR=val`
  // assignments.
  while (pos < cmd.length) {
    while (pos < cmd.length && (cmd[pos] === ' ' || cmd[pos] === '\t')) {
      pos++;
    }
    const redirMatch = /^(?:\d+)?(?:>>|>&|<&|<>|>\||&>>|&>|[<>])/.exec(
      cmd.slice(pos),
    );
    if (!redirMatch) {
      break;
    }
    const fdDigitsLen = /^\d+/.exec(redirMatch[0])?.[0].length ?? 0;
    if (cmd.startsWith('<<', pos + fdDigitsLen)) {
      break;
    }
    const op = redirMatch[0];
    pos += op.length;
    while (pos < cmd.length && (cmd[pos] === ' ' || cmd[pos] === '\t')) {
      pos++;
    }
    if ((op.endsWith('>&') || op.endsWith('<&')) && cmd[pos] === '-') {
      pos++;
      continue;
    }
    const targetStart = pos;
    let q: "'" | '"' | null = null;
    while (pos < cmd.length) {
      const c = cmd[pos]!;
      if (q) {
        if (c === q) q = null;
        pos++;
      } else if (c === "'" || c === '"') {
        q = c;
        pos++;
      } else if (' \t<>&'.includes(c)) {
        break;
      } else {
        pos++;
      }
    }
    if (pos === targetStart || q !== null) {
      return false;
    }
  }
  const match = SAFE_PRECEDING_COMMAND_HEAD.exec(cmd.slice(pos));
  if (!match) {
    return false;
  }
  return !UNSAFE_PRECEDING_HEREDOC_BUILTINS.has(match[1]!);
}

function partitionCommandForRules(
  command: string,
  toolName: string,
  baseCwd: string,
): CommandRulePartition {
  if (
    toolName === 'run_shell_command' &&
    getShellConfiguration().shell === 'bash'
  ) {
    const partitioned = partitionBashHeredocs(command, baseCwd);
    if (partitioned) {
      const outerCommands: string[] = [];
      let lastHeredocOuterIndex = -1;
      for (let idx = 0; idx < partitioned.outerChunks.length; idx++) {
        const chunk = partitioned.outerChunks[idx]!;
        if (!chunk.trim()) continue;
        for (const seg of splitCompoundCommand(chunk)) {
          outerCommands.push(seg);
        }
        if (idx <= partitioned.lastHeredocChunkIndex) {
          lastHeredocOuterIndex = outerCommands.length - 1;
        }
      }
      let safeBeforeHeredocs = outerCommands.length > 0;
      for (let idx = 0; idx < lastHeredocOuterIndex; idx++) {
        if (!isSafeCommandBeforeHeredoc(outerCommands[idx]!)) {
          safeBeforeHeredocs = false;
          break;
        }
      }
      if (safeBeforeHeredocs) {
        return {
          outerCommands,
          heredocBodies: partitioned.bodies,
          postHeredocOuterEntries: partitioned.postHeredocOuterEntries,
          hasHeredoc: true,
        };
      }
    }
  }
  return {
    outerCommands: splitCommandForRules(command, toolName),
    heredocBodies: [],
    postHeredocOuterEntries: [],
    hasHeredoc: false,
  };
}

/**
 * Collect all segments that restrictive (`deny` / `ask`) Bash rules must
 * inspect for a partitioned heredoc command.
 *
 * Includes the full conservative `splitCommandForRules(command, toolName)`
 * result as a baseline superset (guaranteeing zero restrictive regressions vs
 * unpartitioned splitting even across multi-heredoc quote parity edge cases),
 * plus per-body and per-line segments whenever an unclosed quote inside a
 * heredoc body swallowed newlines.
 */
function collectRestrictiveHeredocSegments(
  command: string,
  toolName: string,
  bodies: readonly HeredocBodyEntry[],
): string[] {
  const seen = new Set<string>();
  const segments: string[] = [];
  const enqueue = (seg: string): void => {
    const trimmed = seg.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    segments.push(trimmed);
  };

  for (const seg of splitCommandForRules(command, toolName)) {
    enqueue(seg);
  }
  for (const { body } of bodies) {
    for (const seg of splitCompoundCommand(body)) {
      enqueue(seg);
    }
    if (body.includes('#')) {
      const stripped = stripBashComments(body);
      if (stripped !== body) {
        for (const seg of splitCompoundCommand(stripped)) {
          enqueue(seg);
        }
      }
    }
  }

  // Re-split yielded segments on a fresh scan (matching base's recursive
  // per-segment splitting when arithmeticDepth leaked across `# ((` + `&`),
  // and expand lines when an unclosed quote swallowed newlines.
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.includes('\n')) {
      for (const line of seg.split('\n')) {
        if (!line.trim()) continue;
        for (const lineSeg of splitCompoundCommand(line)) {
          enqueue(lineSeg);
        }
      }
    }
    const sub = splitCommandForRules(seg, toolName);
    if (sub.length > 1) {
      for (const s of sub) {
        enqueue(s);
      }
    }
  }
  return segments;
}

/**
 * Split a command for `Bash(...)` rule matching, recognising a trailing Bash
 * comment when it is safe to do so (#11815).
 *
 * The fast path needs one property, not string equality: a `#` recognised
 * here must still begin a comment in the text the shell executes. Equality is
 * unachievable — `ShellTool.execute()` splices attribution trailers into a
 * quoted `git commit -m` / `gh pr create --body` argument after this decision,
 * and `cmd`/PowerShell execution prepends an `applyUtf8Prefix()` encoding
 * prefix. The property survives the trailer splice only because both
 * rewriters trim a trailing unquoted comment first, so the splice lands ahead
 * of the `#`; a rewriter that spliced after it would insert a newline that
 * ends the comment and revives the tail.
 *
 * `monitor` is excluded because its scanned string is not an invocation at
 * all: `normalizePermissionContext()` substitutes the quote-stripped
 * `normalizeMonitorCommand().safetyCommand` reconstruction while monitor
 * spawns `spawnCommand`, so a `#` that the spawned shell sees inside the
 * wrapper's inner quotes would be scanned here as an unquoted comment start
 * and swallow a separator the spawned command really executes. Monitor
 * therefore keeps the conservative splitter, and stays covered by `Bash(...)`
 * rules through it.
 */
function splitCommandForRules(command: string, toolName: string): string[] {
  if (
    toolName !== 'run_shell_command' ||
    getShellConfiguration().shell !== 'bash' ||
    command.includes('\n') ||
    command.includes('\r')
  ) {
    return splitCompoundCommand(command);
  }

  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === '\\' || ch === '$' || ch === '`' || ';&|(){}<>'.includes(ch)) {
      return splitCompoundCommand(command);
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (
      ch === '#' &&
      !inSingle &&
      !inDouble &&
      // Bash only treats ASCII space and tab as word boundaries here. A line
      // whose first non-whitespace character is `#` is deliberately not
      // collapsed — at index 0 or behind leading spaces/tabs, and regardless
      // of any later `#` in the comment text: the collapsed segment would
      // start with `#`, so no `Bash(...)` rule could match it any more and an
      // explicit user rule would silently stop applying. Testing the line
      // rather than this `#` is what makes a second word-start `#` on an
      // otherwise comment-only line split conservatively too.
      (command[i - 1] === ' ' || command[i - 1] === '\t') &&
      !command.trimStart().startsWith('#')
    ) {
      return [command];
    }
  }

  return splitCompoundCommand(command);
}

/**
 * Minimal interface for the parts of Config used by PermissionManager.
 * Keeps the dependency explicit and avoids a circular import on the
 * full Config class.
 *
 * Each getter already returns a fully-merged list: persistent settings rules
 * plus any SDK / CLI params that have been folded in by the Config layer.
 * PermissionManager therefore only needs these three getters.
 */
export interface PermissionManagerConfig {
  getToolRegistry?(): Pick<ToolRegistry, 'getMcpToolIdentities'>;
  getShellExecutionSandbox?(): unknown;
  getToolMode?(): ToolMode;
  /** Merged allow-rules (settings + coreTools + allowedTools). */
  getPermissionsAllow(): string[] | undefined;
  /** Merged ask-rules (settings only). */
  getPermissionsAsk(): string[] | undefined;
  /** Merged deny-rules (settings + excludeTools). */
  getPermissionsDeny(): string[] | undefined;
  /** Project root directory (for resolving path patterns). */
  getProjectRoot?(): string;
  /** Current working directory (for resolving path patterns). */
  getCwd?(): string;
  /**
   * Live folder trust. Read on every permission decision for the session
   * allow rules a project skill granted (`trustGated`): those apply only
   * while the folder is explicitly trusted. Absent denies repository grants.
   */
  isExplicitlyTrustedFolder?(): boolean;
  /**
   * Returns the current approval mode (plan/default/auto-edit/yolo).
   * Used by `getDefaultMode()` to determine the fallback when no rule matches.
   */
  getApprovalMode?(): string;
  /**
   * Returns the legacy coreTools allowlist.
   *
   * When non-empty, only the tools in this list will be considered enabled at
   * the registry level — all other tools will be excluded from registration.
   * This preserves the original `tools.core` whitelist semantic inside
   * PermissionManager, so `createToolRegistry` can use a single
   * `pm.isToolEnabled()` check without any legacy fallback.
   *
   * @deprecated Configure tool availability via `permissions.deny` rules
   *             (e.g. `"Bash"` to block all shell commands) instead.
   */
  getCoreTools?(): string[] | undefined;

  /**
   * Returns the tool names from `settings.tools.eager`, the dedicated
   * eager-schema allowlist.
   *
   * When this list is present, even if explicitly empty, eager-by-default
   * built-in tools NOT named in it are demoted to deferred. Tools already
   * deferred by default stay deferred even when named; `tools.visible`
   * promotes those tools at startup. `undefined` means no restriction.
   *
   * This is deliberately a separate key from `permissions.allow`, which is
   * pure auto-approval and never affects registration (#10075).
   */
  getEagerTools?(): readonly string[] | undefined;
}

/**
 * Manages tool and command permissions by evaluating a set of
 * prioritised rules against allow / ask / deny lists.
 *
 * Rule evaluation order (highest priority first):
 *   1. deny rules  → PermissionDecision.deny
 *   2. ask  rules  → PermissionDecision.ask
 *   3. allow rules → PermissionDecision.allow
 *   4. (no match)  → PermissionDecision.default
 *
 * Rules can come from three sources, checked in order within each type:
 *   - Session rules  (in-memory only, added during the current session)
 *   - Persistent rules (from settings files, passed via ConfigParameters)
 *
 * Legacy params (coreTools / allowedTools / excludeTools) are converted
 * to in-memory rules for backward compatibility with the SDK API.
 */
export class PermissionManager {
  /** Persistent rules loaded from settings (all scopes merged). */
  private persistentRules: PermissionRuleSet = {
    allow: [],
    ask: [],
    deny: [],
  };

  /** In-memory rules added for the current session only. */
  private sessionRules: PermissionRuleSet = {
    allow: [],
    ask: [],
    deny: [],
  };

  /**
   * Bounded FIFO cache of pure heredoc partition / virtual-op / restrictive-
   * segment analyses shared across `hasRelevantRules`, `evaluate`,
   * `findMatchingDenyRule`, and `hasMatchingAskRule` for the same command.
   */
  private heredocAnalysisCache = new Map<string, HeredocAnalysisCacheEntry>();

  /**
   * Allow rules temporarily removed while the user is in AUTO mode.
   * Populated by `stripDangerousRulesForAutoMode` (called from
   * `Config.setApprovalMode` on AUTO entry) and drained by
   * `restoreDangerousRules` (called on AUTO exit). `undefined` means
   * "not currently in AUTO mode" — distinct from "no rules stripped".
   */
  private strippedAllowRules?: {
    persistent: PermissionRule[];
    session: PermissionRule[];
  };

  /**
   * Canonical tool names from the legacy `coreTools` allowlist.
   * When non-null, `isToolEnabled()` rejects any tool not in this set.
   * Populated during `initialize()` from `config.getCoreTools()`.
   */
  private coreToolsAllowList: Set<string> | null = null;

  /**
   * Canonical tool names from the `settings.tools.eager` allowlist, or
   * `null` when the setting is absent (the default — every tool keeps its
   * normal registration). An empty array is NOT null: it is an active
   * allowlist naming nothing, which defers every non-exempt tool.
   *
   * Matching goes through `toolMatchesRuleToolName`, the same helper the
   * permission rules use, so aliases (`ListFiles`) and meta-categories
   * (`Read` covers grep/glob/..., `Bash` covers `monitor`) behave exactly
   * as they do in a rule — one less thing for users to learn.
   *
   * Snapshotted once in `initialize()`. Membership decides only whether a
   * tool's schema rides in the EAGER model request; an omitted tool is
   * `deferred`, never `disabled`, so nothing loses capability (#9827,
   * #10075). Registry composition is a startup decision, consistent with
   * the "Requires restart" semantics of the other tool-availability
   * settings.
   *
   * Permission rules deliberately do NOT feed this set: `permissions.allow`
   * is pure auto-approval and cannot demote, hide, or remove a tool.
   */
  private eagerToolAllowList: string[] | null = null;

  constructor(private readonly config: PermissionManagerConfig) {}

  /**
   * Initialise from the config's permission parameters.
   * Must be called once before any rule lookups.
   *
   * The config getters already return fully-merged lists (settings + SDK params),
   * so we simply parse them into typed rules.
   */
  initialize(): void {
    this.persistentRules = {
      allow: parseRules(this.config.getPermissionsAllow() ?? []),
      ask: parseRules(this.config.getPermissionsAsk() ?? []),
      deny: parseRules(this.config.getPermissionsDeny() ?? []),
    };

    // Build the coreTools allowlist (legacy whitelist semantic).
    // Each entry may be a bare name ("Bash", "read_file") or include a specifier
    // ("Bash(ls -l)") – we normalise to canonical tool names and ignore specifiers
    // because the registry check is at the tool level, not the invocation level.
    const rawCoreTools = this.config.getCoreTools?.();
    if (rawCoreTools && rawCoreTools.length > 0) {
      this.coreToolsAllowList = new Set(
        rawCoreTools.map((t) => parseRule(t).toolName),
      );
    }

    // When the session starts in AUTO (via `tools.approvalMode: 'auto'` in
    // settings.json or `--approval-mode auto` on the CLI), the constructor
    // sets approvalMode before PermissionManager is wired up. Catch that
    // case here so AUTO-on-startup sessions get dangerous allow rules
    // stripped, same as sessions that switch to AUTO via Shift+Tab.
    if (this.config.getApprovalMode?.() === 'auto') {
      this.stripDangerousRulesForAutoMode();
    }

    // Snapshot the `settings.tools.eager` allowlist. Only an ARRAY
    // activates it: `undefined`, `null`, or any non-array value means no
    // restriction, while an explicitly empty array is an active allowlist
    // that names nothing and therefore defers every non-exempt tool.
    // `tools.core` differs: its empty list is treated as unset.
    //
    // Entries are parsed with the same rule parser the permission rules
    // use so alias forms (`ListFiles`) and stray specifiers
    // (`Bash(npm test)`) normalise to a canonical tool name; the eager
    // gate is tool-level, not invocation-level. Empty/whitespace-only and
    // malformed entries are dropped, which can leave an active allowlist
    // matching nothing — deferring more than intended is recoverable
    // (ToolSearch still reaches every tool), whereas silently ignoring a
    // configured list would resend exactly the schemas the user asked to
    // keep out (#9827). Dropped entries are warned on the console because
    // the debug log file is off in default runs.
    const rawEagerTools = this.config.getEagerTools?.();
    if (Array.isArray(rawEagerTools)) {
      const canonicalNames: string[] = [];
      const droppedEntries: string[] = [];
      for (const entry of rawEagerTools) {
        if (typeof entry !== 'string' || entry.trim() === '') {
          droppedEntries.push(JSON.stringify(entry));
          continue;
        }
        const rule = parseRule(entry);
        if (rule.invalid) {
          droppedEntries.push(JSON.stringify(entry));
          continue;
        }
        canonicalNames.push(rule.toolName);
      }
      if (droppedEntries.length > 0) {
        // eslint-disable-next-line no-console -- operator-facing breadcrumb; the debug log file is off in default runs, where this reshaping would otherwise be invisible
        console.warn(
          `tools.eager: ignoring ${droppedEntries.length} unusable entr${
            droppedEntries.length === 1 ? 'y' : 'ies'
          } (${droppedEntries.join(', ')}). ` +
            `The allowlist stays active with ${canonicalNames.length} entr${
              canonicalNames.length === 1 ? 'y' : 'ies'
            }, so every other non-exempt tool is deferred to tool_search.`,
        );
      }
      this.eagerToolAllowList = canonicalNames;
    } else {
      this.eagerToolAllowList = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Core evaluation
  // ---------------------------------------------------------------------------

  /**
   * Evaluate the permission decision for a given tool invocation context.
   *
   * @param ctx - The context containing the tool name and optional command.
   * @returns A PermissionDecision indicating how to handle this tool call.
   */
  async evaluate(ctx: PermissionCheckContext): Promise<PermissionDecision> {
    ctx = this.normalizePermissionContext(ctx);
    const { command, toolName } = ctx;

    // ── Cross-command virtual-op pass (shell tools only) ─────────────────
    // Run the compound-aware extractor on the FULL original command before
    // splitting. This is the single source of truth for cd tracking and
    // recursive shell-wrapper unwrapping — without it, splitting first
    // would discard the cd context, so a rule like
    // `deny: ["Write(.qwen/settings.json)"]` would miss
    // `cd .qwen && bash -lc 'echo > settings.json'`.
    //
    // Virtual-op verdicts can only ESCALATE the overall decision; a
    // 'default' here means "shell semantics have no opinion" and we still
    // need to consult Bash rules below.
    let virtualDecision: PermissionDecision = 'default';
    if (command !== undefined && SHELL_TOOL_NAMES.has(toolName)) {
      const pathCtx: PathMatchContext | undefined =
        this.config.getProjectRoot && this.config.getCwd
          ? {
              projectRoot: this.config.getProjectRoot(),
              cwd: ctx.cwd ?? this.config.getCwd(),
            }
          : undefined;
      const cwd = pathCtx?.cwd ?? process.cwd();
      const ops = extractShellOperationsAcrossCommand(command, cwd);
      virtualDecision = this.evaluateShellVirtualOps(ops, pathCtx);
      // deny short-circuits — most restrictive verdict possible.
      if (virtualDecision === 'deny') return 'deny';
    }

    // ── Bash-rule pass: split compound commands and evaluate each
    // sub-command independently against Bash(...) patterns, returning the
    // most restrictive result. Priority: deny > ask > allow.
    let bashDecision: PermissionDecision;
    if (command !== undefined) {
      const baseCwd = ctx.cwd ?? this.config.getCwd?.() ?? process.cwd();
      const analysis = this.getHeredocAnalysis(command, toolName, baseCwd);
      const { outerCommands, hasHeredoc } = analysis.partition;
      if (outerCommands.length > 1) {
        bashDecision = await this.evaluateCompoundCommand(
          ctx,
          outerCommands,
          hasHeredoc,
        );
      } else {
        const singleCtx = hasHeredoc
          ? { ...ctx, command: outerCommands[0]! }
          : ctx;
        bashDecision = this.evaluateSingle(singleCtx);
        // For shell commands, resolve 'default' to actual permission via AST
        // analysis so the caller always sees a concrete verdict.
        if (
          bashDecision === 'default' &&
          SHELL_TOOL_NAMES.has(toolName) &&
          command !== undefined
        ) {
          bashDecision = hasHeredoc
            ? 'ask'
            : await this.resolveDefaultPermission(
                command,
                ctx.cwd ?? this.config.getCwd?.(),
              );
        }
      }

      if (hasHeredoc && bashDecision !== 'deny') {
        const pathCtx: PathMatchContext | undefined =
          this.config.getProjectRoot && this.config.getCwd
            ? {
                projectRoot: this.config.getProjectRoot(),
                cwd: ctx.cwd ?? this.config.getCwd(),
              }
            : undefined;
        const bodyDecision = this.evaluateHeredocBodiesRestrictive(
          command,
          analysis,
          ctx,
          pathCtx,
        );
        if (bodyDecision === 'deny') {
          return 'deny';
        }
        if (bodyDecision === 'ask' && bashDecision === 'allow') {
          bashDecision = 'ask';
        }
        if (
          bashDecision === 'allow' &&
          !this.hasMatchingToolWideAllowRule(ctx, pathCtx)
        ) {
          bashDecision = 'ask';
        }
      }
    } else {
      bashDecision = this.evaluateSingle(ctx);
    }

    // ── Merge: virtual-op verdict can ESCALATE the bash verdict (to ask /
    // deny) but a 'default' virtual result means "shell semantics have no
    // opinion" and must never override an explicit allow from a Bash
    // rule. (DECISION_PRIORITY.default > DECISION_PRIORITY.allow so the
    // guard is load-bearing.)
    if (
      virtualDecision !== 'default' &&
      DECISION_PRIORITY[virtualDecision] > DECISION_PRIORITY[bashDecision]
    ) {
      return virtualDecision;
    }
    return bashDecision;
  }

  private isMcpAllowAmbiguous(
    pattern: string,
    identity: McpToolIdentity | undefined,
  ): boolean {
    if (identity === undefined) return false;
    const registry = this.config.getToolRegistry?.();
    if (registry === undefined) return false;
    return hasAmbiguousMcpGrant(
      pattern,
      identity,
      registry.getMcpToolIdentities(),
    );
  }

  /**
   * Evaluate a single (non-compound) context against all rules.
   *
   * For shell commands (run_shell_command), the result is the most restrictive
   * of:
   *   1. The base decision from Bash / command-pattern rules.
   *   2. The decision derived from virtual file / network operations extracted
   *      via `extractShellOperationsAcrossCommand` — allows Read/Edit/Write/WebFetch rules
   *      to match equivalent shell commands (e.g. `cat` → Read, `curl` → WebFetch).
   */
  private evaluateSingle(ctx: PermissionCheckContext): PermissionDecision {
    const { toolName, mcpIdentity, command, cwd } = ctx;

    const pathCtx: PathMatchContext | undefined =
      this.config.getProjectRoot && this.config.getCwd
        ? {
            projectRoot: this.config.getProjectRoot(),
            cwd: cwd ?? this.config.getCwd(),
          }
        : undefined;

    const matches = this.createRuleMatcher(ctx, pathCtx);

    // Compute the base decision from explicit Bash/file/domain rules.
    // Using an IIFE to keep the priority-cascade logic clean.
    const baseDecision: PermissionDecision = (() => {
      // Restrictive rules follow canonical destinations; allow rules stay
      // lexical so a symlink cannot widen what the user explicitly allowed.
      // Priority 1: deny rules (session first, then persistent)
      for (const rule of [
        ...this.sessionRules.deny,
        ...this.persistentRules.deny,
      ]) {
        if (matches(rule, true)) return 'deny';
      }
      // Priority 2: ask rules
      for (const rule of [
        ...this.sessionRules.ask,
        ...this.persistentRules.ask,
      ]) {
        if (matches(rule, true)) return 'ask';
      }
      // Priority 3: allow rules
      for (const rule of [
        ...this.activeSessionAllowRules(),
        ...this.persistentRules.allow,
      ]) {
        if (
          matches(rule) &&
          !this.isMcpAllowAmbiguous(rule.toolName, mcpIdentity)
        ) {
          return 'allow';
        }
      }
      return 'default';
    })();

    // `deny` is the most restrictive result — no further checks needed.
    if (baseDecision === 'deny') return 'deny';

    // For shell commands: evaluate virtual file/network operations extracted
    // from the command string against Read/Edit/Write/WebFetch/ListFiles rules.
    //
    // Virtual ops can only ESCALATE a decision (to 'ask' or 'deny').
    // A 'default' virtual result means "shell semantics have no opinion" — it
    // must never downgrade an explicit 'allow' decision from a Bash rule.
    // Example: `git status` has no file ops; an allow rule for `Bash(git *)`
    // should return 'allow', not be downgraded to 'default'.
    if (SHELL_TOOL_NAMES.has(toolName) && command !== undefined) {
      const cwd = pathCtx?.cwd ?? process.cwd();
      // Use the compound-aware extractor here too so a single
      // `evaluateSingle` call on a segment like
      // `bash -lc 'echo > .qwen/settings.json'` still surfaces the inner
      // write to virtual-op rules. The cross-command cd-tracking pass at
      // the top of `evaluate()` handles `cd && wrapper` patterns —
      // per-segment unwrapping handles wrappers in isolation.
      const virtualDecision = this.evaluateShellVirtualOps(
        extractShellOperationsAcrossCommand(command, cwd),
        pathCtx,
      );
      if (
        virtualDecision !== 'default' &&
        DECISION_PRIORITY[virtualDecision] > DECISION_PRIORITY[baseDecision]
      ) {
        return virtualDecision;
      }
    }

    return baseDecision;
  }

  private createRuleMatcher(
    ctx: PermissionCheckContext,
    pathCtx: PathMatchContext | undefined,
  ): (rule: PermissionRule, restrictive?: boolean) => boolean {
    const {
      toolName,
      command,
      filePath,
      domain,
      specifier,
      toolParams,
      toolAliases,
      mcpIdentity,
    } = ctx;
    const sourcePath =
      filePath &&
      getTurnSkillSourcePath(
        path.resolve(pathCtx?.cwd ?? process.cwd(), filePath),
      );
    const filePaths = sourcePath ? [filePath, sourcePath] : [filePath];
    return (rule, restrictive = false) =>
      filePaths.some((permissionPath) =>
        matchesRule(
          rule,
          toolName,
          command,
          permissionPath,
          domain,
          pathCtx,
          specifier,
          toolParams,
          toolAliases,
          restrictive ? 'canonical' : 'lexical',
          mcpIdentity,
          restrictive,
        ),
      );
  }

  /**
   * Evaluate a list of virtual operations (derived from shell command analysis)
   * against all current rules.  Returns the most restrictive matching decision,
   * or `'default'` if no rule matches any operation.
   *
   * Each operation is evaluated as if it were a direct invocation of its
   * `virtualTool` (e.g. `read_file`, `web_fetch`, `edit`), so Read/Edit/etc.
   * rules are applied naturally.
   */
  private evaluateShellVirtualOps(
    ops: ShellOperation[],
    pathCtx: PathMatchContext | undefined,
  ): PermissionDecision {
    if (ops.length === 0) return 'default';

    let worst: PermissionDecision = 'default';

    for (const op of ops) {
      // Evaluate the virtual operation using the standard rule-matching path.
      // Since op.virtualTool ≠ 'run_shell_command', this will not recurse back
      // into the shell-semantics branch.
      let opDecision = this.evaluateSingle({
        toolName: op.virtualTool,
        cwd: pathCtx?.cwd,
        filePath: op.filePath,
        domain: op.domain,
      });

      if (
        op.cwdUnknown &&
        op.pathMayDependOnCwd &&
        DECISION_PRIORITY[opDecision] < DECISION_PRIORITY.ask &&
        this.hasDenyOrAskRuleForTool(op.virtualTool)
      ) {
        debugLogger.info(
          `PermissionManager: cwdUnknown escalation to 'ask' for virtualTool=${op.virtualTool} filePath=${op.filePath}`,
        );
        opDecision = 'ask';
      }

      if (DECISION_PRIORITY[opDecision] > DECISION_PRIORITY[worst]) {
        worst = opDecision;
        if (worst === 'deny') return 'deny'; // short-circuit
      }
    }

    return worst;
  }

  private hasDenyOrAskRuleForTool(toolName: string): boolean {
    return [
      ...this.sessionRules.ask,
      ...this.persistentRules.ask,
      ...this.sessionRules.deny,
      ...this.persistentRules.deny,
    ].some(
      (rule) =>
        !rule.invalid && toolMatchesRuleToolName(rule.toolName, toolName),
    );
  }

  private hasVirtualOpRules(rules: readonly PermissionRule[]): boolean {
    return rules.some(
      (rule) =>
        !rule.invalid &&
        VIRTUAL_SHELL_OP_TOOLS.some((virtualTool) =>
          toolMatchesRuleToolName(rule.toolName, virtualTool),
        ),
    );
  }

  private hasMatchingToolWideAllowRule(
    ctx: PermissionCheckContext,
    pathCtx: PathMatchContext | undefined,
  ): boolean {
    const matches = this.createRuleMatcher(ctx, pathCtx);
    for (const rule of [
      ...this.activeSessionAllowRules(),
      ...this.persistentRules.allow,
    ]) {
      if (
        (!rule.specifier || rule.specifier === '*') &&
        matches(rule) &&
        !this.isMcpAllowAmbiguous(rule.toolName, ctx.mcpIdentity)
      ) {
        return true;
      }
    }
    return false;
  }

  private getHeredocAnalysis(
    command: string,
    toolName: string,
    baseCwd: string,
  ): HeredocAnalysisCacheEntry {
    const shell =
      toolName === 'run_shell_command' ? getShellConfiguration().shell : '';
    const cacheKey = `${shell}\0${toolName}\0${baseCwd}\0${command}`;
    const cached = this.heredocAnalysisCache.get(cacheKey);
    if (cached) {
      return cached;
    }
    const partition = partitionCommandForRules(command, toolName, baseCwd);
    const entry: HeredocAnalysisCacheEntry = {
      partition,
      bodyVirtualOpsByBaselineCwd: new Map(),
    };
    if (partition.hasHeredoc) {
      if (
        this.heredocAnalysisCache.size >= MAX_HEREDOC_ANALYSIS_CACHE_ENTRIES
      ) {
        const oldest = this.heredocAnalysisCache.keys().next().value;
        if (oldest !== undefined) {
          this.heredocAnalysisCache.delete(oldest);
        }
      }
      this.heredocAnalysisCache.set(cacheKey, entry);
    }
    return entry;
  }

  private getHeredocBodyVirtualOps(
    analysis: HeredocAnalysisCacheEntry,
    baselineCwd: string,
  ): ShellOperation[] {
    let ops = analysis.bodyVirtualOpsByBaselineCwd.get(baselineCwd);
    if (!ops) {
      ops = extractHeredocBodyVirtualOps(
        analysis.partition.heredocBodies,
        baselineCwd,
        analysis.partition.postHeredocOuterEntries,
      );
      analysis.bodyVirtualOpsByBaselineCwd.set(baselineCwd, ops);
    }
    return ops;
  }

  private getHeredocRestrictiveSegments(
    analysis: HeredocAnalysisCacheEntry,
    command: string,
    toolName: string,
  ): readonly string[] {
    if (!analysis.restrictiveSegments) {
      analysis.restrictiveSegments = collectRestrictiveHeredocSegments(
        command,
        toolName,
        analysis.partition.heredocBodies,
      );
    }
    return analysis.restrictiveSegments;
  }

  private hasDirectRulesForTool(
    rules: readonly PermissionRule[],
    ctx: PermissionCheckContext,
  ): boolean {
    return rules.some(
      (rule) =>
        !rule.invalid &&
        (toolMatchesRuleToolName(rule.toolName, ctx.toolName) ||
          (ctx.toolAliases?.includes(rule.toolName) ?? false)),
    );
  }

  private evaluateHeredocBodiesRestrictive(
    command: string,
    analysis: HeredocAnalysisCacheEntry,
    ctx: PermissionCheckContext,
    pathCtx: PathMatchContext | undefined,
  ): 'deny' | 'ask' | 'default' {
    const denyRules = [...this.sessionRules.deny, ...this.persistentRules.deny];
    const askRules = [...this.sessionRules.ask, ...this.persistentRules.ask];
    if (denyRules.length === 0 && askRules.length === 0) {
      return 'default';
    }

    const combinedRules = [...denyRules, ...askRules];
    const checkVirtualOps =
      SHELL_TOOL_NAMES.has(ctx.toolName) &&
      this.hasVirtualOpRules(combinedRules);
    const baselineCwd = pathCtx?.cwd ?? process.cwd();

    let worst: 'deny' | 'ask' | 'default' = 'default';

    if (checkVirtualOps) {
      const bodyOpsDecision = this.evaluateShellVirtualOps(
        this.getHeredocBodyVirtualOps(analysis, baselineCwd),
        pathCtx,
      );
      if (bodyOpsDecision === 'deny') {
        return 'deny';
      }
      if (bodyOpsDecision === 'ask') {
        worst = 'ask';
      }
    }

    if (!this.hasDirectRulesForTool(combinedRules, ctx)) {
      return worst;
    }

    for (const subCmd of this.getHeredocRestrictiveSegments(
      analysis,
      command,
      ctx.toolName,
    )) {
      const matches = this.createRuleMatcher(
        { ...ctx, command: subCmd },
        pathCtx,
      );
      for (const rule of denyRules) {
        if (matches(rule, true)) {
          return 'deny';
        }
      }
      if (worst !== 'ask') {
        for (const rule of askRules) {
          if (matches(rule, true)) {
            worst = 'ask';
            break;
          }
        }
      }
    }

    return worst;
  }

  /**
   * Evaluate a compound command by splitting it into sub-commands,
   * evaluating each independently, and returning the most restrictive result.
   *
   * Restriction order: deny > ask > allow
   *
   * When a sub-command returns 'default' (no rule matches), it is resolved to
   * the actual default permission using AST analysis:
   *   - Read-only command (cd, ls, git status, etc.) → 'allow'
   *   - Otherwise (including command substitution) → 'ask'
   *
   * Example: with rules `allow: [git checkout *]`
   *   - "cd /path && git checkout -b feature" → allow (cd) + allow (rule) → allow
   *   - "rm /path && git checkout -b feature" → ask (rm) + allow (rule) → ask
   *   - "evil-cmd && git checkout" (deny: [evil-cmd]) → deny + allow → deny
   */
  private async evaluateCompoundCommand(
    ctx: PermissionCheckContext,
    subCommands: string[],
    defaultAsAsk = false,
  ): Promise<PermissionDecision> {
    let mostRestrictive: 'allow' | 'ask' = 'allow';
    const changesDirectory = subCommands.some((command) =>
      /^\s*(?:cd|pushd)(?:\s|$)/.test(command),
    );
    const cwd = ctx.cwd ?? this.config.getCwd?.();
    let fullCommandDefaultDecision: 'allow' | 'ask' | undefined;

    for (const subCmd of subCommands) {
      const subCtx: PermissionCheckContext = {
        ...ctx,
        command: subCmd,
      };
      const rawDecision = this.evaluateSingle(subCtx);

      // Short-circuit: deny is the most restrictive possible.
      if (rawDecision === 'deny') {
        return 'deny';
      }

      if (rawDecision === 'ask') {
        mostRestrictive = 'ask';
        continue;
      }

      // resolveDefaultPermission only returns 'allow' | 'ask' (never 'deny'),
      // so once mostRestrictive is already 'ask', remaining iterations only
      // need evaluateSingle() above to detect 'deny' rules. When
      // defaultAsAsk is true (heredoc commands), any unmatched segment means
      // no tool-wide allow rule matched and the caller will floor non-deny
      // verdicts at 'ask', so AST analysis cannot affect the outcome. When
      // changesDirectory is true, the full-command AST check uses constant
      // arguments and is memoized across sub-commands.
      if (rawDecision === 'default' && mostRestrictive !== 'ask') {
        if (defaultAsAsk) {
          mostRestrictive = 'ask';
          continue;
        }
        const decision = changesDirectory
          ? (fullCommandDefaultDecision ??= await this.resolveDefaultPermission(
              ctx.command!,
              cwd,
            ))
          : await this.resolveDefaultPermission(subCmd, cwd);
        if (decision === 'ask') {
          mostRestrictive = 'ask';
        }
      }
    }

    return mostRestrictive;
  }

  /**
   * Resolve 'default' permission to actual permission using AST analysis.
   * This mirrors the logic in ShellToolInvocation.getDefaultPermission().
   *
   * Command substitution ($(), ``, <(), >()) is NOT a hard deny here — it
   * falls through to 'ask' along with every other non-read-only command, so
   * the user (or YOLO mode) can decide. The user-facing warning is surfaced
   * by ShellToolInvocation.getConfirmationDetails so the confirmation prompt
   * still flags the substitution clearly. See issue #4093 for why a hard
   * deny here is wrong: it (a) cannot be overridden by YOLO mode and (b)
   * fires inconsistently based on whether the PermissionManager has
   * "relevant" rules for the surrounding compound command.
   *
   * @param command - The shell command to analyze.
   * @returns 'allow' for read-only, 'ask' otherwise.
   */
  private async resolveDefaultPermission(
    command: string,
    cwd?: string,
  ): Promise<'allow' | 'ask'> {
    if (this.config.getShellExecutionSandbox?.()) return 'ask';
    try {
      const isReadOnly = cwd
        ? await isShellCommandReadOnlyASTInDirectory(command, cwd)
        : await isShellCommandReadOnlyAST(command);
      if (isReadOnly) {
        return 'allow';
      }
    } catch (e) {
      // Mirror the equivalent logging in `ShellToolInvocation.getDefaultPermission`
      // (shell.ts) and `MonitorToolInvocation.getDefaultPermission` (monitor.ts).
      // Pre-#4386 we had a regex `detectCommandSubstitution` safety net here;
      // with that gone, the AST check is the sole gatekeeper, so a silent
      // catch makes parser regressions invisible.
      debugLogger.warn('AST read-only check failed, falling back to ask:', e);
    }

    return 'ask';
  }

  private normalizePermissionContext(
    ctx: PermissionCheckContext,
  ): PermissionCheckContext {
    if (ctx.toolName !== 'monitor' || ctx.command === undefined) {
      return ctx;
    }

    // Note on cwd: callers wired through `buildPermissionCheckContext`
    // already populate `ctx.cwd` from the monitor's `directory` parameter
    // (see permission-helpers.ts), and the spread below preserves it. That
    // is what makes relative-path rules — including those derived from
    // virtual shell ops in evaluateSingle() — resolve against the monitor's
    // working directory rather than the global config cwd. Direct callers
    // of `evaluate()` that bypass that helper must pass `cwd` themselves.
    return {
      ...ctx,
      command: normalizeMonitorCommand(ctx.command).safetyCommand,
    };
  }

  // ---------------------------------------------------------------------------
  // Registry-level helper
  // ---------------------------------------------------------------------------

  /**
   * Core tools that are subject to the coreTools allowlist check.
   *
   * Tools NOT in this set bypass the check. Two categories live outside:
   * - Dynamically discovered tools (MCP, Skill).
   * - Synthetic system tools that the framework injects when a feature is
   *   opted into and that have no meaning when missing — `agent`,
   *   `exit_plan_mode`, `ask_user_question`, `task_stop`, `send_message`,
   *   `structured_output` (registered only when `--json-schema` is set).
   *   Excluding `structured_output` from `--core-tools` would leave a
   *   `--json-schema` run with no terminal contract, so the synthetic
   *   tool stays available regardless of the allowlist (deny rules still
   *   apply).
   */
  private static readonly CORE_TOOLS = new Set([
    'read_file',
    'zoom_image',
    'write_file',
    'edit',
    'notebook_edit',
    'glob',
    'grep_search',
    'run_shell_command',
    'list_directory',
    'read_mcp_resource',
    'web_fetch',
    'web_search',
    'todo_write',
    'save_memory',
    'manage_memory',
    'search_memory',
    'lsp',
    'cron_create',
    'cron_list',
    'cron_delete',
    'loop_wakeup',
    'create_sub_session',
    'monitor',
    'autofix_pr',
  ]);

  /**
   * Synthetic plan-mode lifecycle tools that must stay registered even under
   * an active `settings.tools.eager` allowlist. The plan-mode system
   * reminder instructs the model to present its plan by calling
   * `exit_plan_mode`, and `enter_plan_mode` / `ask_user_question` are the
   * sanctioned plan-flow entry and clarification tools; dropping their
   * schemas makes the plan flow impossible to complete (#9827). They belong
   * to the same exemption class as `structured_output` and the "synthetic
   * system tools" the CORE_TOOLS docstring names — deny rules still apply.
   */
  private static readonly PLAN_LIFECYCLE_TOOLS: ReadonlySet<string> = new Set([
    ToolNames.EXIT_PLAN_MODE,
    ToolNames.ENTER_PLAN_MODE,
    ToolNames.ASK_USER_QUESTION,
  ]);

  /**
   * Check if a tool is a core tool subject to the coreTools allowlist check.
   */
  private isCoreTool(toolName: string): boolean {
    return PermissionManager.CORE_TOOLS.has(toolName);
  }

  /**
   * Determine whether a tool is callable in this session.
   *
   * Returns `true` for `registered` AND `deferred` tools: a deferred tool
   * is still registered — it is merely hidden from the eager model request
   * and reachable via ToolSearch + ToolCall — so a call to it must flow
   * through the normal approval evaluation, not a permission error (#10075). Only
   * `disabled` tools (whole-tool deny rule, or unlisted in the legacy
   * `coreTools` allowlist) return `false`.
   *
   * Specifier-based deny rules such as `"Bash(rm -rf *)"` never disable the
   * tool — they only deny specific invocations at runtime. Likewise,
   * specifier-based allow rules such as `"Bash(npm test)"` cover the tool
   * for allowlist membership — the allowlist is tool-level, not
   * invocation-level.
   *
   * Non-core tools (MCP, Skill, Agent, etc.) skip the coreTools allowlist
   * check because they are dynamically discovered or essential for system
   * operation. The `settings.tools.eager` allowlist does apply to them
   * (except the exempt families, see {@link getToolRegistrationStatus}),
   * which is how e.g. `send_message` / `update_goal` schemas are kept out
   * of the eager model request (#9827) — but it only ever demotes them to
   * `deferred`, so this method still reports them enabled.
   */
  async isToolEnabled(
    toolName: string,
    toolAliases?: readonly string[],
    mcpIdentity?: { serverName: string; serverToolName: string },
  ): Promise<boolean> {
    return (
      (await this.getToolRegistrationStatus(
        toolName,
        toolAliases,
        mcpIdentity,
      )) !== 'disabled'
    );
  }

  /**
   * Whether a tool is excluded by the legacy `coreTools` allowlist
   * (`--core-tools` / `tools.core`). Unlike `settings.tools.eager` — which
   * demotes unlisted tools to `deferred` — the legacy coreTools knob keeps
   * its documented hard-disable semantic: an unlisted core tool is not
   * registered at all.
   */
  isToolDisabledByCoreToolsAllowList(toolName: string): boolean {
    const canonicalName = resolveToolName(toolName);
    return (
      this.isCoreTool(canonicalName) &&
      this.coreToolsAllowList !== null &&
      this.coreToolsAllowList.size > 0 &&
      !this.coreToolsAllowList.has(canonicalName)
    );
  }

  /**
   * Built-in/system tools that are exempt from the `settings.tools.eager`
   * allowlist — always `registered` (subject to deny rules). See
   * {@link getToolRegistrationStatus} for the per-family rationale.
   */
  private isExemptFromEagerAllowList(canonicalName: string): boolean {
    return (
      canonicalName === ToolNames.STRUCTURED_OUTPUT ||
      PermissionManager.PLAN_LIFECYCLE_TOOLS.has(canonicalName) ||
      canonicalName === ToolNames.TASK_STOP ||
      canonicalName === ToolNames.TOOL_CALL ||
      canonicalName === ToolNames.TOOL_SEARCH ||
      canonicalName.startsWith('mcp__') ||
      canonicalName.startsWith('computer_use__')
    );
  }

  /**
   * Determine how a tool participates in the registry for this session.
   *
   * While the `settings.tools.eager` allowlist is active (see
   * `isEagerToolAllowListActive`), a built-in tool not named in it is
   * `deferred`, NOT `disabled`: it stays registered — listed in `/tools`,
   * discoverable and callable through the ToolSearch + ToolCall bridge — but its schema is kept out
   * of the eager model request, which is the #9827 guarantee. Call-time
   * approval for such a tool falls back to the normal permission
   * evaluation (ask / approval-mode), so nothing loses capability
   * silently (#10075).
   *
   * Permission rules are NOT consulted here. `permissions.allow` is pure
   * auto-approval: it never demotes, hides, or removes a tool, which is
   * the #10075 decoupling. Restricting the eager tool surface is the job
   * of the dedicated `tools.eager` key.
   *
   * Exempt from the allowlist (always `registered` unless denied):
   * - MCP tools (`mcp__*`): dynamically discovered and filtered via the
   *   per-server `includeTools` / `excludeTools` and `tools.disabled`
   *   knobs instead — same bypass the legacy coreTools allowlist had.
   * - `structured_output`: the synthetic terminal contract for
   *   `--json-schema` runs; removing it leaves such runs with no way to
   *   finish (deny rules still apply to it).
   * - Plan-mode lifecycle tools (`exit_plan_mode` / `enter_plan_mode` /
   *   `ask_user_question`): the plan-mode system reminder tells the model
   *   to call `exit_plan_mode` to present a plan, so their schemas must
   *   reach the model for the sanctioned plan flow to complete (#9827).
   * - `task_stop`: registered tools advertise it to the model —
   *   `run_shell_command`'s schema says to use `task_stop` to stop a
   *   background command (and not to use broad process-name kills), and
   *   the background-promotion result instructs `task_stop({ task_id })`
   *   verbatim. It is `shouldDefer=true` (task-stop.ts), the exact
   *   property the computer_use__* exemption below cites: deferred
   *   schemas never enter the eager model request, so gating it buys
   *   nothing for the schema-shrink goal and only strips the sanctioned
   *   stop flow while the tool that advertises it stays listed (#9827).
   * - Computer Use tools (`computer_use__*`): the generated cua-driver
   *   surface (35 tools, `computerUseEnabled` defaults to true) has no
   *   alias entry, meta-category, or wildcard rule form — the wire names
   *   churn on every cua-driver version bump (see tool-names.ts), so no
   *   concise allow rule can keep the family listed. Every member is
   *   `shouldDefer=true`, so the schemas never enter the eager model
   *   request anyway: gating them buys nothing for the schema-shrink
   *   goal and only strips capability, including ToolSearch
   *   discoverability. The legacy `tools.core` gate never dropped them
   *   either (non-core tools bypassed it) (#9827).
   * - `tool_search` and `tool_call`: the deferred-tool discovery and
   *   invocation surfaces. When either bridge is absent from the registry,
   *   client.ts
   *   (`resolveDeferredToolsForReminder`) eagerly force-reveals EVERY
   *   registered deferred tool — all `mcp__*` tools and the deferred
   *   `computer_use__*` family — into the eager model request, and
   *   `preloadDeferredToolsWithinBudget` early-returns without it, so
   *   gating either bridge under a narrow allowlist inverts the
   *   schema-shrink goal into maximal schema bloat for exactly the
   *   deferred families the exemptions above preserve for ToolSearch
   *   discoverability. The bridge tools are never `shouldDefer`, so their
   *   own schema cost is unchanged by keeping them listed. ToolSearch and
   *   ToolCall together make the deferred-not-disabled semantic usable
   *   (#10075).
   *
   * `disabled` is reserved for the hard gates: a whole-tool deny rule
   * (deny always wins over eager-allowlist membership), or the legacy
   * `coreTools` allowlist, whose documented semantic is hard exclusion
   * and which — unlike `tools.eager` — predates the deferred demotion and
   * is set deliberately (#9827).
   */
  async getToolRegistrationStatus(
    toolName: string,
    toolAliases?: readonly string[],
    mcpIdentity?: { serverName: string; serverToolName: string },
  ): Promise<ToolRegistrationStatus> {
    const canonicalName = resolveToolName(toolName);

    // Deny rules win over everything: a whole-tool deny removes the tool
    // from the session regardless of eager-allowlist membership.
    // evaluate({ toolName }) without a command will only match rules that
    // have no specifier, which is the correct registry-level check.
    // `toolAliases` carries the tool's advertised permissionAliases so a
    // deny written in a legacy MCP spelling still matches; without them the
    // registered name alone cannot recover an unsafe raw prefix (#10199).
    const decision = await this.evaluate({
      toolName: canonicalName,
      toolAliases,
      mcpIdentity,
    });
    if (decision === 'deny') {
      return 'disabled';
    }

    // The legacy coreTools allowlist keeps its hard-disable semantic.
    if (this.isToolDisabledByCoreToolsAllowList(canonicalName)) {
      return 'disabled';
    }

    if (
      this.eagerToolAllowList &&
      !this.isExemptFromEagerAllowList(canonicalName) &&
      !this.eagerToolAllowList.some((eagerName) =>
        toolMatchesRuleToolName(eagerName, canonicalName),
      )
    ) {
      return 'deferred';
    }

    // Review can enable workflow mid-session. Defer its Code Mode description
    // to keep the cached declaration stable unless an eager list was supplied.
    if (
      canonicalName === ToolNames.WORKFLOW &&
      this.config.getToolMode?.() === ToolMode.CodeModeOnly &&
      this.eagerToolAllowList === null
    ) {
      return 'deferred';
    }

    return 'registered';
  }

  /**
   * Whether the `settings.tools.eager` allowlist is active for this session.
   * See the `eagerToolAllowList` field for the activation contract
   * (snapshot at `initialize()`, restart-scoped).
   */
  isEagerToolAllowListActive(): boolean {
    return this.eagerToolAllowList !== null;
  }

  /**
   * Find the first deny rule that matches the given context.
   * Returns the raw rule string if found, or undefined if no deny rule matches.
   *
   * Useful for providing user-visible feedback about which rule caused a denial.
   */
  findMatchingDenyRule(ctx: PermissionCheckContext): string | undefined {
    ctx = this.normalizePermissionContext(ctx);
    const {
      toolName,
      toolAliases,
      mcpIdentity,
      command,
      cwd,
      filePath,
      domain,
      specifier,
      toolParams,
    } = ctx;

    const pathCtx: PathMatchContext | undefined =
      this.config.getProjectRoot && this.config.getCwd
        ? {
            projectRoot: this.config.getProjectRoot(),
            cwd: cwd ?? this.config.getCwd(),
          }
        : undefined;

    const denyRules = [...this.sessionRules.deny, ...this.persistentRules.deny];
    if (denyRules.length === 0) {
      return undefined;
    }

    const checkVirtualOps =
      SHELL_TOOL_NAMES.has(toolName) &&
      command !== undefined &&
      this.hasVirtualOpRules(denyRules);

    // ── Cross-command virtual-op pass (shell tools only) ─────────────────
    // Mirrors evaluate(): a shell command can be denied by a Read/Edit/Write/
    // WebFetch rule matching an operation extracted from the command, even
    // though the deny rule's toolName (e.g. `read_file`) never matches the
    // shell tool name. Without this pass the citation silently drops.
    if (checkVirtualOps) {
      const cwdForOps = pathCtx?.cwd ?? process.cwd();
      const rule = this.findMatchingDenyRuleForVirtualOps(
        extractShellOperationsAcrossCommand(command, cwdForOps),
        denyRules,
        pathCtx,
      );
      if (rule) {
        return rule;
      }
    }

    // ── Compound-command pass ────────────────────────────────────────────
    // Mirrors evaluate(): each segment is evaluated independently, so a deny
    // rule matching any segment is the deciding rule. Recurse per segment so
    // nested compounds and per-segment virtual ops are covered.
    if (SHELL_TOOL_NAMES.has(toolName) && command !== undefined) {
      const baseCwd = ctx.cwd ?? this.config.getCwd?.() ?? process.cwd();
      const analysis = this.getHeredocAnalysis(command, toolName, baseCwd);
      const { outerCommands, hasHeredoc } = analysis.partition;
      if (hasHeredoc) {
        for (const subCmd of outerCommands) {
          const rule = this.findMatchingDenyRule({ ...ctx, command: subCmd });
          if (rule) {
            return rule;
          }
        }
        const baselineCwd = pathCtx?.cwd ?? process.cwd();
        if (checkVirtualOps) {
          const rule = this.findMatchingDenyRuleForVirtualOps(
            this.getHeredocBodyVirtualOps(analysis, baselineCwd),
            denyRules,
            pathCtx,
          );
          if (rule) {
            return rule;
          }
        }
        if (this.hasDirectRulesForTool(denyRules, ctx)) {
          for (const subCmd of this.getHeredocRestrictiveSegments(
            analysis,
            command,
            toolName,
          )) {
            const matches = this.createRuleMatcher(
              { ...ctx, command: subCmd },
              pathCtx,
            );
            for (const rule of denyRules) {
              if (matches(rule, true)) {
                return rule.raw;
              }
            }
          }
        }
      } else if (outerCommands.length > 1) {
        for (const subCmd of outerCommands) {
          const rule = this.findMatchingDenyRule({ ...ctx, command: subCmd });
          if (rule) {
            return rule;
          }
        }
      }
    }

    // ── Single-context match ─────────────────────────────────────────────
    const matchArgs = [
      toolName,
      command,
      filePath,
      domain,
      pathCtx,
      specifier,
      toolParams,
      toolAliases,
    ] as const;

    for (const rule of denyRules) {
      if (matchesRule(rule, ...matchArgs, 'canonical', mcpIdentity, true)) {
        return rule.raw;
      }
    }
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // Shell command helper
  // ---------------------------------------------------------------------------

  /**
   * Determine the permission decision for a specific shell command string.
   *
   * This hardcodes `toolName: 'run_shell_command'`, so the Bash comment fast
   * path in `splitCommandForRules` applies to whatever string a caller passes,
   * not only to text the shell will literally execute. Three production
   * callers pass something other than the original command:
   * `checkCommandPermissions` (utils/shell-utils.ts) and
   * `ShellTool.getConfirmationDetails` (tools/shell.ts) pass
   * `splitCommands()` fragments, while
   * `packages/cli/src/services/prompt-processors/shellProcessor.ts` passes a
   * whole un-split `!{...}` injection.
   *
   * The one-physical-line guard in `splitCommandForRules` is load-bearing, not
   * unreachable, and must stay: `splitCommands` splits `\n`/`\r\n` only outside
   * quotes, backticks and substitutions, so a fragment can still contain one —
   * `splitCommands("git status # don't\nrm -rf /tmp/x")` returns a single
   * fragment. `checkCommandPermissions` additionally normalizes with
   * `trim().replace(/\s+/g, ' ')`, which folds a lone `\r`, `\v`, `\f`, NBSP or
   * U+2028 into a space — so on that path the `\r` disjunct is not what keeps
   * the result sound; its pre-split and `detectCommandSubstitution`'s hard
   * denial are (see #12089). A future caller that passes a reconstruction
   * which was NOT split that way — the `monitor` failure mode documented on
   * `splitCommandForRules` — would inherit the comment fast path with no
   * guard. Gate such a caller on the invocation instead of routing another
   * reconstruction through here.
   *
   * @param command - The shell command to evaluate.
   * @returns The PermissionDecision for this command.
   */
  async isCommandAllowed(
    command: string,
    cwd?: string,
  ): Promise<PermissionDecision> {
    return this.evaluate({
      toolName: 'run_shell_command',
      command,
      cwd,
    });
  }

  // ---------------------------------------------------------------------------
  // Relevance check
  // ---------------------------------------------------------------------------

  /**
   * Check whether any rule (allow, ask, or deny) in the current rule set
   * matches the given invocation context.
   *
   * This allows the scheduler to skip the full `evaluate()` call when no
   * rules are relevant, preserving the tool's `getDefaultPermission()` result
   * as-is.
   *
   * "Relevant" means at least one rule's toolName matches AND, if the rule
   * has a specifier, it also matches the context's command/filePath/domain.
   *
   * Examples for Shell executing `git clone xxx`:
   *   - "Bash"               → matches (tool-level rule, no specifier)
   *   - "Bash(git *)"        → matches (git sub-command wildcard)
   *   - "Bash(git clone *)"  → matches (exact sub-command wildcard)
   *   - "Bash(git add *)"    → no match (different sub-command)
   *   - "Edit"               → no match (different tool)
   *
   * @param ctx - Permission check context.
   * @returns true if at least one rule matches.
   */
  hasRelevantRules(ctx: PermissionCheckContext): boolean {
    ctx = this.normalizePermissionContext(ctx);
    const { toolName, mcpIdentity, command, cwd } = ctx;

    const pathCtx: PathMatchContext | undefined =
      this.config.getProjectRoot && this.config.getCwd
        ? {
            projectRoot: this.config.getProjectRoot(),
            cwd: cwd ?? this.config.getCwd(),
          }
        : undefined;

    const allowRules = [
      ...this.activeSessionAllowRules(),
      ...this.persistentRules.allow,
    ];
    const restrictiveRules = [
      ...this.sessionRules.ask,
      ...this.persistentRules.ask,
      ...this.sessionRules.deny,
      ...this.persistentRules.deny,
    ];
    if (allowRules.length === 0 && restrictiveRules.length === 0) {
      return false;
    }

    // ── Cross-command virtual-op pass (shell tools only) ─────────────────
    // Run before the splitCompound recursion so cd tracking and recursive
    // wrapper unwrapping see the FULL original command. Required so
    // rules like `Write(.qwen/settings.json)` are recognised as relevant
    // for `cd .qwen && bash -lc 'echo > settings.json'`.
    if (
      SHELL_TOOL_NAMES.has(toolName) &&
      command !== undefined &&
      this.hasVirtualOpRules([...allowRules, ...restrictiveRules])
    ) {
      const cwdForOps = pathCtx?.cwd ?? process.cwd();
      const ops = extractShellOperationsAcrossCommand(command, cwdForOps);
      if (
        ops.some((op) => {
          if (
            op.cwdUnknown &&
            op.pathMayDependOnCwd &&
            this.hasDenyOrAskRuleForTool(op.virtualTool)
          ) {
            return true;
          }

          const matches = this.createRuleMatcher(
            {
              toolName: op.virtualTool,
              filePath: op.filePath,
              domain: op.domain,
            },
            pathCtx,
          );
          return (
            restrictiveRules.some((rule) => matches(rule, true)) ||
            allowRules.some((rule) => matches(rule))
          );
        })
      ) {
        return true;
      }
    }

    if (SHELL_TOOL_NAMES.has(ctx.toolName) && command !== undefined) {
      const baseCwd = ctx.cwd ?? this.config.getCwd?.() ?? process.cwd();
      const analysis = this.getHeredocAnalysis(command, toolName, baseCwd);
      const { outerCommands, hasHeredoc } = analysis.partition;
      if (hasHeredoc) {
        if (
          outerCommands.some((subCmd) =>
            this.hasRelevantRules({ ...ctx, command: subCmd }),
          )
        ) {
          return true;
        }
        if (restrictiveRules.length === 0) {
          return false;
        }
        return this.heredocBodiesMatchRestrictiveRules(
          command,
          analysis,
          ctx,
          pathCtx,
          restrictiveRules,
          (virtualTool) => this.hasDenyOrAskRuleForTool(virtualTool),
        );
      }
      if (outerCommands.length > 1) {
        return outerCommands.some((subCmd) =>
          this.hasRelevantRules({ ...ctx, command: subCmd }),
        );
      }
    }

    const matches = this.createRuleMatcher(ctx, pathCtx);
    return (
      restrictiveRules.some((rule) => matches(rule, true)) ||
      allowRules.some(
        (rule) =>
          matches(rule) &&
          !this.isMcpAllowAmbiguous(rule.toolName, mcpIdentity),
      )
    );
  }

  /**
   * Returns true when the invocation is matched by an explicit `ask` rule.
   *
   * This is intentionally narrower than `evaluate(ctx) === 'ask'`. Shell
   * commands can resolve to `ask` simply because they are non-read-only and no
   * explicit allow/deny rule matched. That fallback should still allow users to
   * create new allow rules, so callers must only hide "Always allow" when a
   * real ask rule matched.
   */
  hasMatchingAskRule(ctx: PermissionCheckContext): boolean {
    ctx = this.normalizePermissionContext(ctx);
    const { toolName, command, cwd } = ctx;

    const pathCtx: PathMatchContext | undefined =
      this.config.getProjectRoot && this.config.getCwd
        ? {
            projectRoot: this.config.getProjectRoot(),
            cwd: cwd ?? this.config.getCwd(),
          }
        : undefined;

    const askRules = [...this.sessionRules.ask, ...this.persistentRules.ask];
    if (askRules.length === 0) {
      return false;
    }

    const checkVirtualOps =
      SHELL_TOOL_NAMES.has(toolName) &&
      command !== undefined &&
      this.hasVirtualOpRules(askRules);

    // ── Cross-command virtual-op pass (shell tools only) ─────────────────
    // See `hasRelevantRules` for the rationale; same cd-tracking and
    // wrapper-unwrapping requirement applies to ask rules.
    if (checkVirtualOps) {
      const cwdForOps = pathCtx?.cwd ?? process.cwd();
      if (
        this.virtualOpsMatchRules(
          extractShellOperationsAcrossCommand(command, cwdForOps),
          pathCtx,
          askRules,
          (virtualTool) => this.hasAskRuleForTool(virtualTool),
        )
      ) {
        return true;
      }
    }

    if (SHELL_TOOL_NAMES.has(ctx.toolName) && command !== undefined) {
      const baseCwd = ctx.cwd ?? this.config.getCwd?.() ?? process.cwd();
      const analysis = this.getHeredocAnalysis(command, toolName, baseCwd);
      const { outerCommands, hasHeredoc } = analysis.partition;
      if (hasHeredoc) {
        if (
          outerCommands.some((subCmd) =>
            this.hasMatchingAskRule({ ...ctx, command: subCmd }),
          )
        ) {
          return true;
        }
        return this.heredocBodiesMatchRestrictiveRules(
          command,
          analysis,
          ctx,
          pathCtx,
          askRules,
          (virtualTool) => this.hasAskRuleForTool(virtualTool),
        );
      }
      if (outerCommands.length > 1) {
        return outerCommands.some((subCmd) =>
          this.hasMatchingAskRule({ ...ctx, command: subCmd }),
        );
      }
    }

    const matches = this.createRuleMatcher(ctx, pathCtx);
    return askRules.some((rule) => matches(rule, true));
  }

  private findMatchingDenyRuleForVirtualOps(
    ops: readonly ShellOperation[],
    denyRules: readonly PermissionRule[],
    pathCtx: PathMatchContext | undefined,
  ): string | undefined {
    for (const op of ops) {
      const matches = this.createRuleMatcher(
        {
          toolName: op.virtualTool,
          filePath: op.filePath,
          domain: op.domain,
        },
        pathCtx,
      );
      for (const rule of denyRules) {
        if (matches(rule, true)) {
          return rule.raw;
        }
      }
    }
    return undefined;
  }

  private virtualOpsMatchRules(
    ops: readonly ShellOperation[],
    pathCtx: PathMatchContext | undefined,
    rules: readonly PermissionRule[],
    cwdUnknownCheck: (virtualTool: string) => boolean,
  ): boolean {
    return ops.some((op) => {
      if (
        op.cwdUnknown &&
        op.pathMayDependOnCwd &&
        cwdUnknownCheck(op.virtualTool)
      ) {
        return true;
      }
      const matches = this.createRuleMatcher(
        {
          toolName: op.virtualTool,
          filePath: op.filePath,
          domain: op.domain,
        },
        pathCtx,
      );
      return rules.some((rule) => matches(rule, true));
    });
  }

  private heredocBodiesMatchRestrictiveRules(
    command: string,
    analysis: HeredocAnalysisCacheEntry,
    ctx: PermissionCheckContext,
    pathCtx: PathMatchContext | undefined,
    rules: readonly PermissionRule[],
    cwdUnknownCheck: (virtualTool: string) => boolean,
  ): boolean {
    const checkVirtualOps = this.hasVirtualOpRules(rules);
    const baselineCwd = pathCtx?.cwd ?? process.cwd();

    if (checkVirtualOps) {
      if (
        this.virtualOpsMatchRules(
          this.getHeredocBodyVirtualOps(analysis, baselineCwd),
          pathCtx,
          rules,
          cwdUnknownCheck,
        )
      ) {
        return true;
      }
    }

    if (!this.hasDirectRulesForTool(rules, ctx)) {
      return false;
    }

    for (const subCmd of this.getHeredocRestrictiveSegments(
      analysis,
      command,
      ctx.toolName,
    )) {
      const matches = this.createRuleMatcher(
        { ...ctx, command: subCmd },
        pathCtx,
      );
      if (rules.some((rule) => matches(rule, true))) {
        return true;
      }
    }

    return false;
  }

  private hasAskRuleForTool(toolName: string): boolean {
    return [...this.sessionRules.ask, ...this.persistentRules.ask].some(
      (rule) =>
        !rule.invalid && toolMatchesRuleToolName(rule.toolName, toolName),
    );
  }

  // ---------------------------------------------------------------------------
  // Session rule management
  // ---------------------------------------------------------------------------

  /**
   * The session allow rules in force right now: every rule the user granted,
   * plus the repository-granted (`trustGated`) ones only while the folder is
   * trusted. Trust is re-read on every call — `Config.isExplicitlyTrustedFolder()` is
   * live under an IDE connection — so a revocation mid-session suspends a
   * project skill's grants at the next decision, and a later grant of trust
   * restores them, the second side of the gate `applySideEffects` enforces
   * on the way in.
   */
  private activeSessionAllowRules(): PermissionRule[] {
    const trusted = this.config.isExplicitlyTrustedFolder?.() ?? false;
    return trusted
      ? this.sessionRules.allow
      : this.sessionRules.allow.filter((rule) => !rule.trustGated);
  }

  /**
   * Add a session-level allow rule (in-memory, cleared when the session ends).
   * Used when the user clicks "Always allow for this session".
   *
   * Purely an auto-approval grant: allow rules never affect registration, so
   * this can neither reveal nor hide a tool (#10075).
   *
   * @param raw - The raw rule string, e.g. "Bash(git status)".
   * @param options - `trustGated`: the grant came from repository-controlled
   *   configuration (a project skill's `allowedTools`) and applies only
   *   while the folder is trusted — see `PermissionRule.trustGated`.
   */
  addSessionAllowRule(raw: string, options?: { trustGated?: boolean }): void {
    if (raw && raw.trim()) {
      const rule = parseRule(raw);
      if (options?.trustGated) rule.trustGated = true;
      if (rule.invalid) {
        debugLogger.warn(
          `Ignoring malformed allow rule (unbalanced parentheses): ${rule.raw}`,
        );
        warnDroppedPermissionRule(rule.raw, 'allow');
        return;
      }
      // AUTO mode invariant: while dangerous allow rules are stripped,
      // any newly added allow rule that is itself dangerous must be
      // stashed alongside the strip rather than made active. Without
      // this, a user clicking "Always allow" on a fallback prompt for
      // a Bash invocation could persist `Bash` or `Bash(python *)` and
      // every subsequent AUTO call would bypass the classifier. See
      // dangerousRules.ts for the classifier-bypass criteria.
      if (this.strippedAllowRules && isDangerousAllowRule(rule)) {
        // Deduplicate on raw string — matches the persistent-stash branch
        // in addPersistentRule. A repeated "Always allow" choice for the
        // same rule must not pile copies into the session stash.
        const exists = this.strippedAllowRules.session.some(
          (r) => r.raw === rule.raw,
        );
        if (!exists) {
          this.strippedAllowRules.session.push(rule);
        }
        debugLogger.info(
          `Stashed newly added dangerous allow rule while in AUTO mode: ${rule.raw}`,
        );
        return;
      }
      // Deduplicate on raw string — mirrors addPersistentRule and the
      // dangerous-stash branch above. Reload cycles (e.g. /unskill +
      // re-invoke) re-run applySkillAllowedTools; without this guard the
      // skill's allowedTools list would accumulate on every cycle.
      // The kept entry's trust gating takes the WIDER of the two grants: a
      // user grant of the same raw outranks a repo grant, so an ungated
      // arrival clears the flag on the kept entry — otherwise the user's
      // grant would inherit the repo grant's suspension when folder trust
      // is revoked. A gated re-arrival (a skill reload) stays an
      // idempotent skip and never re-gates a rule the user holds.
      const existing = this.sessionRules.allow.find((r) => r.raw === rule.raw);
      if (existing) {
        if (!options?.trustGated) existing.trustGated = false;
        return;
      }
      this.sessionRules.allow.push(rule);
    }
  }

  /**
   * Add a session-level deny rule (in-memory, cleared when the session ends).
   */
  addSessionDenyRule(raw: string): void {
    if (raw && raw.trim()) {
      const rule = parseRule(raw);
      if (rule.invalid) {
        debugLogger.warn(
          `Ignoring malformed deny rule (unbalanced parentheses): ${rule.raw}`,
        );
        warnDroppedPermissionRule(rule.raw, 'deny');
        return;
      }
      this.sessionRules.deny.push(rule);
    }
  }

  /**
   * Add a session-level ask rule (in-memory, cleared when the session ends).
   */
  addSessionAskRule(raw: string): void {
    if (raw && raw.trim()) {
      const rule = parseRule(raw);
      if (rule.invalid) {
        debugLogger.warn(
          `Ignoring malformed ask rule (unbalanced parentheses): ${rule.raw}`,
        );
        warnDroppedPermissionRule(rule.raw, 'ask');
        return;
      }
      this.sessionRules.ask.push(rule);
    }
  }

  // ---------------------------------------------------------------------------
  // Persistent rule management
  // ---------------------------------------------------------------------------

  /**
   * Add a single persistent rule to the specified type.
   * This modifies the in-memory rule set; the caller is responsible for
   * persisting the change to disk (e.g. by writing to settings.json).
   *
   * @param raw - The raw rule string, e.g. "Bash(git *)"
   * @param type - 'allow' | 'ask' | 'deny'
   * @returns The parsed rule that was added.
   */
  addPersistentRule(raw: string, type: RuleType): PermissionRule {
    const rule = parseRule(raw);
    if (rule.invalid) {
      debugLogger.warn(
        `Ignoring malformed ${type} rule (unbalanced parentheses): ${rule.raw}`,
      );
      warnDroppedPermissionRule(rule.raw, type);
      return rule;
    }
    // AUTO mode invariant: see addSessionAllowRule above. A dangerous
    // allow rule persisted while in AUTO must not become active until
    // the user exits AUTO — otherwise an "Always allow" choice on a
    // fallback prompt would bypass the classifier from that point on.
    // The settings.json write is still performed by the caller (this
    // method only manages the in-memory ruleset), so the rule reaches
    // disk and will activate normally on the next non-AUTO start.
    if (
      type === 'allow' &&
      this.strippedAllowRules &&
      isDangerousAllowRule(rule)
    ) {
      const exists = this.strippedAllowRules.persistent.some(
        (r) => r.raw === rule.raw,
      );
      if (!exists) {
        this.strippedAllowRules.persistent.push(rule);
      }
      debugLogger.info(
        `Stashed newly added dangerous persistent allow rule while in AUTO mode: ${rule.raw}`,
      );
      return rule;
    }
    // Deduplicate: skip if a rule with the same raw string already exists
    const exists = this.persistentRules[type].some((r) => r.raw === rule.raw);
    if (!exists) {
      this.persistentRules[type].push(rule);
    }
    return rule;
  }

  /**
   * Remove a persistent rule matching the given raw string from the
   * specified type.  Removes the first match only.
   *
   * @returns true if a rule was removed, false if no matching rule was found.
   */
  removePersistentRule(raw: string, type: RuleType): boolean {
    const rules = this.persistentRules[type];
    const idx = rules.findIndex((r) => r.raw === raw);
    if (idx !== -1) {
      rules.splice(idx, 1);
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Default mode
  // ---------------------------------------------------------------------------

  /**
   * Return the current default approval mode from config.
   * This is used by the UI layer when `evaluate()` returns 'default' to
   * determine the actual behavior (ask vs allow).
   */
  getDefaultMode(): string {
    return this.config.getApprovalMode?.() ?? 'default';
  }

  /**
   * Update the persistent deny rules (called after migrating settings).
   * Replaces the persistent deny rule set entirely.
   */
  updatePersistentRules(ruleSet: Partial<PermissionRuleSet>): void {
    if (ruleSet.allow !== undefined) {
      this.persistentRules.allow = ruleSet.allow;
    }
    if (ruleSet.ask !== undefined) {
      this.persistentRules.ask = ruleSet.ask;
    }
    if (ruleSet.deny !== undefined) {
      this.persistentRules.deny = ruleSet.deny;
    }
  }

  // ---------------------------------------------------------------------------
  // Listing rules (for /permissions UI)
  // ---------------------------------------------------------------------------

  /**
   * Return all active rules with their types and scopes, suitable for
   * display in the /permissions dialog.
   */
  listRules(): RuleWithSource[] {
    const result: RuleWithSource[] = [];

    const addRules = (
      rules: PermissionRule[],
      type: RuleType,
      scope: RuleScope,
    ) => {
      for (const rule of rules) {
        if (!rule.invalid) {
          result.push({ rule, type, scope });
        }
      }
    };

    addRules(this.sessionRules.deny, 'deny', 'session');
    addRules(this.persistentRules.deny, 'deny', 'user');
    addRules(this.sessionRules.ask, 'ask', 'session');
    addRules(this.persistentRules.ask, 'ask', 'user');
    addRules(this.activeSessionAllowRules(), 'allow', 'session');
    addRules(this.persistentRules.allow, 'allow', 'user');

    return result;
  }

  /**
   * Return a summary of active allow rules (raw strings), including
   * both session and persistent rules.  Used for telemetry.
   */
  getAllowRawStrings(): string[] {
    return [
      ...this.sessionRules.allow.map((r) => r.raw),
      ...this.persistentRules.allow.map((r) => r.raw),
    ];
  }

  // ---------------------------------------------------------------------------
  // AUTO mode dangerous-rule stash
  // ---------------------------------------------------------------------------

  /**
   * Remove any allow rules whose breadth would defeat the AUTO classifier
   * (see {@link findDangerousAllowRules}) and stash them for restore.
   * Idempotent — calling twice while in AUTO is a no-op. Deny rules are
   * never stripped; users intend deny rules as hard blocks regardless of
   * mode.
   */
  stripDangerousRulesForAutoMode(): {
    persistent: PermissionRule[];
    session: PermissionRule[];
  } {
    if (this.strippedAllowRules) {
      return this.strippedAllowRules;
    }

    const persistentDangerous = findDangerousAllowRules(
      this.persistentRules.allow,
    );
    const sessionDangerous = findDangerousAllowRules(this.sessionRules.allow);

    if (persistentDangerous.length === 0 && sessionDangerous.length === 0) {
      this.strippedAllowRules = { persistent: [], session: [] };
      return this.strippedAllowRules;
    }

    const persistentDangerousSet = new Set(persistentDangerous);
    const sessionDangerousSet = new Set(sessionDangerous);

    this.persistentRules.allow = this.persistentRules.allow.filter(
      (r) => !persistentDangerousSet.has(r),
    );
    this.sessionRules.allow = this.sessionRules.allow.filter(
      (r) => !sessionDangerousSet.has(r),
    );

    this.strippedAllowRules = {
      persistent: persistentDangerous,
      session: sessionDangerous,
    };
    return this.strippedAllowRules;
  }

  /**
   * Reverse of {@link stripDangerousRulesForAutoMode}: re-attach previously
   * stripped allow rules to their original scope. Idempotent when not
   * currently in AUTO.
   */
  restoreDangerousRules(): void {
    if (!this.strippedAllowRules) return;
    if (this.strippedAllowRules.persistent.length > 0) {
      this.persistentRules.allow = [
        ...this.persistentRules.allow,
        ...this.strippedAllowRules.persistent,
      ];
    }
    if (this.strippedAllowRules.session.length > 0) {
      this.sessionRules.allow = [
        ...this.sessionRules.allow,
        ...this.strippedAllowRules.session,
      ];
    }
    this.strippedAllowRules = undefined;
  }

  /**
   * Drop every session allow rule, including any stashed by AUTO mode.
   * Called when the process swaps sessions: `PermissionManager` outlives the
   * swap, so a skill's `allowedTools` granted for one session would otherwise
   * keep auto-approving in the next.
   */
  clearSessionAllowRules(): void {
    this.sessionRules.allow = [];
    if (this.strippedAllowRules) {
      this.strippedAllowRules.session = [];
    }
  }

  /**
   * Return a snapshot of currently-stashed dangerous allow rules.
   * Used by the UI to surface a "the following rules are disabled in AUTO
   * mode" notice. Returns `undefined` when not currently in AUTO.
   */
  getStrippedDangerousRules():
    | {
        persistent: readonly PermissionRule[];
        session: readonly PermissionRule[];
      }
    | undefined {
    return this.strippedAllowRules;
  }
}
