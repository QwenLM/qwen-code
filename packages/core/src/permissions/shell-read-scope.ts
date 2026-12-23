/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { getFileReadDefaultPermission } from '../tools/file-read-permission.js';
import {
  collectDescendants,
  getArgumentNodes,
  getCommandName,
  isShellCommandReadOnlyASTInDirectory,
  parseShellCommand,
} from '../utils/shellAstParser.js';
import { realpathNearestExisting } from '../utils/paths.js';
import { shellWords } from './shell-semantics.js';

/** Read-only commands whose arguments never name a file to open. */
const COMMANDS_WITHOUT_FILES = new Set(
  'basename dirname echo printenv printf ps pwd where which whoami'.split(' '),
);
/** Their first operand is a pattern or program unless an option supplies it. */
const PATTERN_COMMANDS = new Set([
  'awk',
  'git grep',
  'grep',
  'rg',
  'ripgrep',
  'sed',
]);
/** Also options whose separate value would be taken for that operand. */
const PATTERN_OPTION = /^(?:-[^-]*[ef]|--(?:exp|fi|reg|exclude-f|ignore-file))/;
/**
 * Short options that take a value, which is the rest of the word or else the
 * next word. Only list a letter that takes a value in every version of the
 * command: the next word may go unchecked.
 */
const VALUE_OPTIONS = new Map([
  ['git diff', /[GOS]/],
  ['git grep', /[ABCefm]/],
  ['git log', /[GOS]/],
  ['git show', /[GOS]/],
  ['grep', /[ABCDdefm]/],
  ['rg', /[ABCEMTdefgjmrt]/],
  ['ripgrep', /[ABCEMTdefgjmrt]/],
  ['sed', /[ef]/],
]);
/** Those whose value is a file; the others take text. */
const FILE_VALUE = /[Of]/;
const TEXT_OPTION = /^--(?:expression|grep|regexp)=/;
/** These options read the names of the files to open from another file. */
const FILE_LIST_OPTION = /^-?-files0|^--(?:fi?l?e?s?(?:=|$)|fromfile)/;
/** Options whose value is a separator, so a `/` there is not a path. */
const SEPARATOR_OPTIONS = new Map([
  ['awk', '-F'],
  ['column', '-s'],
  ['cut', '-d'],
  ['sort', '-t'],
]);
const UNQUOTED_GLOB = /(?:^|[^$])[*?[]/;
/** A pattern such as `.*` or `.?` can match the parent directory. */
const PARENT_GLOB = /(?:^|\/)\.{1,2}[*?[]/;
/** Joins after which a command may run although an earlier `cd` failed. */
const RUNS_AFTER_FAILURE = /[;\n(]|\|\||(?:^|[^&>])&(?:[^&>]|$)/;
const MAX_DIRECTORIES = 32;
const EXPANSIONS = new Set([
  'simple_expansion',
  'expansion',
  'arithmetic_expansion',
]);
const BRACE_LIST = /\{[^}]*(?:,|\.\.)[^}]*\}/;
const STANDARD_STREAM = /^\/dev\/(?:null|stdin|fd\/0)$/;

type SyntaxNode = Awaited<ReturnType<typeof parseShellCommand>>['rootNode'];

const isQuoted = (node: SyntaxNode): boolean =>
  node.type === 'raw_string' || node.type === 'string';

/**
 * Where a word leads. `..` has two readings: as written, which is how `cd`
 * takes it, and with each link followed first, which is how opening a file does.
 */
function resolveBothWays(directory: string, word: string): string[] {
  if (!word.includes('..')) return [path.resolve(directory, word)];
  const root = path.isAbsolute(word) ? path.parse(word).root : '';
  let opened = root || realpathNearestExisting(directory);
  for (const segment of word.slice(root.length).split(path.sep)) {
    opened = realpathNearestExisting(path.resolve(opened, segment));
  }
  return [path.resolve(directory, word), opened];
}

/** The word the shell passes on, or null when only the shell can tell. */
function staticWord(node: SyntaxNode): string | null {
  if (collectDescendants(node, EXPANSIONS).length > 0) return null;
  if (
    !isQuoted(node) &&
    (BRACE_LIST.test(node.text) ||
      PARENT_GLOB.test(node.text) ||
      /\$['"]/.test(node.text))
  ) {
    return null;
  }
  const words = shellWords(node.text);
  return words.length === 1 ? words[0]! : null;
}

/**
 * Where the segments that `isAllowed` accepts sit in the command. A segment
 * that does not directly follow the previous one cannot be placed for certain,
 * so it and the rest are left out.
 */
function locateAllowed(
  command: string,
  segments: readonly string[],
  isAllowed: (segment: string) => boolean,
): Array<[start: number, end: number]> {
  const ranges: Array<[number, number]> = [];
  let end = 0;
  for (const segment of segments) {
    const start = command.indexOf(segment, end);
    if (start < 0 || !/^[\s;&|()]*$/.test(command.slice(end, start))) break;
    end = start + segment.length;
    if (isAllowed(segment)) ranges.push([start, end]);
  }
  return ranges;
}

/**
 * Whether every path a read-only command names passes `canRead`. Anything
 * that cannot be resolved without running the shell counts as not readable.
 * Parts inside `allowedRanges` already have permission and are not checked.
 */
async function readsOnlyAllowedPaths(
  command: string,
  cwd: string,
  canRead: (filePath: string) => boolean,
  allowedRanges: ReadonlyArray<[start: number, end: number]>,
): Promise<boolean> {
  const tree = await parseShellCommand(command);
  try {
    // A relative word is checked against each directory the command may be in.
    let directories = [cwd];
    const cdMustSucceed = !RUNS_AFTER_FAILURE.test(command);
    const allowed = (word: string): boolean => {
      if (STANDARD_STREAM.test(word)) return true;
      if (word.startsWith('~')) {
        if (word !== '~' && !word.startsWith('~/')) return false;
        return canRead(path.join(os.homedir(), word.slice(1)));
      }
      const spellings =
        process.platform === 'win32'
          ? [word, word.replace(/\\/g, '/')]
          : [word];
      return spellings.every((spelling) =>
        directories.every((directory) =>
          resolveBothWays(directory, spelling).every(canRead),
        ),
      );
    };

    for (const node of collectDescendants(
      tree.rootNode,
      new Set(['command', 'file_redirect']),
    )) {
      const hasPermission = allowedRanges.some(
        ([start, end]) => node.startIndex >= start && node.endIndex <= end,
      );
      if (node.type === 'file_redirect') {
        if (hasPermission) continue;
        const target = node.childForFieldName('destination');
        const word = target && staticWord(target);
        if (word === null) return false;
        // Descriptor copies such as `2>&1` name no file.
        if (!/^(?:\d+|-)$/.test(word) && !allowed(word)) return false;
        continue;
      }

      const name = getCommandName(node) ?? '';
      // A `cd` still decides where the commands after it read.
      if (hasPermission && name !== 'cd') continue;
      const argNodes = getArgumentNodes(node);
      // The shell itself lists a directory to expand `echo /etc/*`, and in
      // `grep /etc/* x` only the first match is the pattern.
      const globs = argNodes.map(
        (arg) => !isQuoted(arg) && UNQUOTED_GLOB.test(arg.text),
      );
      if (COMMANDS_WITHOUT_FILES.has(name) && !globs.includes(true)) continue;
      const args = argNodes.map(staticWord);
      if (args.includes(null)) return false;
      const words = args as string[];
      // An awk program can queue more input files by itself.
      if (name === 'awk' && words.some((word) => word.includes('ARG'))) {
        return false;
      }

      if (name === 'cd') {
        const target = words.find((word) => !/^-[LPe@]*$|^--$/.test(word));
        // Without a target, or with `-`, the destination is not in the command.
        if (!target || words.includes('-')) return false;
        if (!hasPermission && !allowed(target)) return false;
        const targets = directories.flatMap((directory) =>
          resolveBothWays(directory, target),
        );
        directories = [
          ...new Set(
            cdMustSucceed && node.parent?.type === 'list'
              ? targets
              : [...directories, ...targets],
          ),
        ];
        if (directories.length > MAX_DIRECTORIES) return false;
        continue;
      }

      // Commands such as `ls` read the directory they run in.
      if (!allowed('.')) return false;

      const program = name === 'git' ? `git ${words[0]}` : name;
      let pattern =
        PATTERN_COMMANDS.has(program) &&
        !words.some((word) => PATTERN_OPTION.test(word));
      const separator = SEPARATOR_OPTIONS.get(name);
      const valueOption = VALUE_OPTIONS.get(program);
      let optionsEnded = false;
      let operandSeen = false;
      let previous = '';
      let awaitsValue = '';
      // Whether the word may be the value of the option before it.
      let maybeValue = false;
      for (const [index, word] of words.entries()) {
        if (name === 'git' && index === 0) continue;
        const isGlob = globs[index]!;
        if (awaitsValue) {
          const isFile = FILE_VALUE.test(awaitsValue) && word !== '-';
          awaitsValue = '';
          operandSeen = isGlob;
          if ((isFile || isGlob) && !allowed(word)) return false;
          continue;
        }
        const isSeparator =
          !optionsEnded &&
          separator !== undefined &&
          (previous === separator || word.startsWith(separator));
        previous = previous === separator ? '' : word;
        if (isSeparator && !isGlob) continue;
        if (!optionsEnded && word === '--') {
          // As the value of an option, it does not end them.
          if (maybeValue) operandSeen = true;
          else optionsEnded = true;
        } else if (!optionsEnded && word.startsWith('-') && word !== '-') {
          if (TEXT_OPTION.test(word)) continue;
          if (!valueOption && FILE_LIST_OPTION.test(word)) return false;
          if (word.startsWith('--')) {
            if (!allowed(word.slice(word.indexOf('=') + 1))) return false;
            maybeValue = !word.includes('=');
            continue;
          }
          // In `-fx` and `-nfx` the value can start after any letter, up to
          // the first one that is known to take a value.
          const last = valueOption ? word.search(valueOption) : -1;
          const isText = last > 0 && !FILE_VALUE.test(word.charAt(last));
          const starts = last < 0 ? word.length - 2 : last - Number(isText);
          for (let start = 0; start < starts; start++) {
            if (!allowed(word.slice(start + 2))) return false;
          }
          if (last !== word.length - 1) maybeValue = false;
          else if (!maybeValue && !operandSeen) awaitsValue = word.charAt(last);
        } else {
          // Some commands take every word after the first operand as a file.
          operandSeen = true;
          const isText = pattern && !isGlob;
          pattern = false;
          if (!isText && word !== '-' && !allowed(word)) return false;
        }
      }
    }
    return true;
  } finally {
    tree.delete();
  }
}

/**
 * Whether a shell command may run without approval: it only reads, and only
 * files that the file tools could read without approval too. `granted` holds the
 * command's segments and tells which of them a rule already allows.
 */
export async function isUnpromptedShellRead(
  command: string,
  cwd: string,
  canRead: (filePath: string) => boolean,
  granted?: {
    segments: readonly string[];
    isAllowed: (segment: string) => boolean;
  },
): Promise<boolean> {
  return (
    (await isShellCommandReadOnlyASTInDirectory(command, cwd)) &&
    (await readsOnlyAllowedPaths(
      command,
      cwd,
      canRead,
      granted
        ? locateAllowed(command, granted.segments, granted.isAllowed)
        : [],
    ))
  );
}

export function canReadUnprompted(config: Config) {
  return (filePath: string): boolean =>
    getFileReadDefaultPermission(config, filePath) === 'allow';
}
