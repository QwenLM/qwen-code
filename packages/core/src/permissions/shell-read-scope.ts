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
import {
  isPathWithinRoot,
  resolveWorkspacePath,
} from '../utils/workspaceContext.js';
import { shellWords } from './shell-semantics.js';

/** Read-only commands whose arguments never name a file to open. */
const COMMANDS_WITHOUT_FILES = new Set(
  'basename dirname echo printenv printf ps pwd where which whoami'.split(' '),
);
/** Their first operand is a pattern or program unless an option supplies it. */
const PATTERN_COMMANDS = new Set(['awk', 'grep', 'rg', 'ripgrep', 'sed']);
const PATTERN_OPTION = /^(?:-[^-]*[ef]|--(?:exp|fi|reg))/;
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

function isPatternCommand(name: string, words: string[]): boolean {
  return PATTERN_COMMANDS.has(name) || (name === 'git' && words[0] === 'grep');
}

/** Classify patterns and files once so option values aren't parsed twice. */
export function patternOperands(name: string, words: string[]) {
  const files = new Map<number, string>();
  const expressions = new Set<number>();
  if (!isPatternCommand(name, words)) return { files, expressions };
  let knownGrepOptions = name === 'grep';
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === '--') break;
    if (knownGrepOptions && word === '-e' && i + 1 < words.length) {
      expressions.add(i);
      i++;
    } else if (word === '-f' && i + 1 < words.length) {
      files.set(i, words[i + 1]!);
      i++;
    } else if (word.startsWith('-f') && word.length > 2) {
      files.set(i, word.slice(2));
    } else if (
      knownGrepOptions &&
      expressions.size > 0 &&
      files.size > 0 &&
      !word.startsWith('-')
    ) {
      // With both kinds of pattern, keep positional inputs even if the
      // general extractor consumed one as part of a file option.
      files.set(i, word);
    } else if (word.startsWith('-') && !/^-[EFGcinvwx]+$/.test(word)) {
      // An unrecognised option may consume the next word. Keep checking paths.
      knownGrepOptions = false;
    }
  }
  return { files, expressions };
}

type SyntaxNode = Awaited<ReturnType<typeof parseShellCommand>>['rootNode'];

const isQuoted = (node: SyntaxNode): boolean =>
  node.type === 'raw_string' || node.type === 'string';

/**
 * Where a word leads: as written, which is how `cd` reads `..`, and with each
 * link followed first, which is how opening a file reads it.
 */
function resolveBothWays(directory: string, word: string): string[] {
  const root = path.isAbsolute(word) ? path.parse(word).root : '';
  let opened = root || directory;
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
  isAllowed: (segment: string, index: number) => boolean,
): Array<[start: number, end: number]> {
  const ranges: Array<[number, number]> = [];
  let end = 0;
  for (const [index, segment] of segments.entries()) {
    const start = command.indexOf(segment, end);
    if (start < 0 || !/^[\s;&|()]*$/.test(command.slice(end, start))) break;
    end = start + segment.length;
    if (isAllowed(segment, index)) ranges.push([start, end]);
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
  projectRoot?: string,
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
      // The shell itself lists a directory to expand `echo /etc/*`.
      const expandsGlob = argNodes.some(
        (arg) => !isQuoted(arg) && UNQUOTED_GLOB.test(arg.text),
      );
      const noFiles = COMMANDS_WITHOUT_FILES.has(name) && !expandsGlob;
      // A working directory inside the project is not itself a file read.
      // Check the resolved directory too before skipping the Read rules.
      if (
        noFiles &&
        projectRoot &&
        directories.length === 1 &&
        directories[0] === cwd &&
        argNodes.every((arg) => staticWord(arg) !== null) &&
        (cwd === projectRoot ||
          (isPathWithinRoot(cwd, projectRoot) &&
            isPathWithinRoot(
              resolveWorkspacePath(cwd),
              resolveWorkspacePath(projectRoot),
            )))
      ) {
        continue;
      }
      if (name !== 'cd' && !allowed('.')) return false;
      if (noFiles) continue;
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

      const { files, expressions } = patternOperands(name, words);
      let pattern =
        isPatternCommand(name, words) &&
        !words.some((word) => PATTERN_OPTION.test(word));
      const separator = SEPARATOR_OPTIONS.get(name);
      let optionsEnded = false;
      let previous = '';
      for (let i = name === 'git' ? 1 : 0; i < words.length; i++) {
        const word = words[i]!;
        const isSeparator =
          !optionsEnded &&
          separator !== undefined &&
          (previous === separator || word.startsWith(separator));
        previous = previous === separator ? '' : word;
        if (isSeparator) continue;
        if (!optionsEnded && word === '--') {
          optionsEnded = true;
        } else if (!optionsEnded && word.startsWith('-') && word !== '-') {
          if (FILE_LIST_OPTION.test(word) && name !== 'rg') return false;
          if (expressions.has(i)) {
            i++;
            continue;
          }
          const file = files.get(i);
          if (file !== undefined) {
            if (!allowed(file)) return false;
            if (word === '-f') i++;
            continue;
          }
          // Other options may also have a path attached.
          const equals = word.startsWith('--') ? word.indexOf('=') : -1;
          const value =
            equals >= 0
              ? word.slice(equals + 1)
              : word.slice(Math.max(word.search(/~|\/|\.\./), 0));
          if (!allowed(value)) return false;
        } else if (pattern) {
          pattern = false;
        } else if (word !== '-' && !allowed(word)) {
          return false;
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
    isAllowed: (segment: string, index: number) => boolean;
  },
  projectRoot?: string,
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
      projectRoot,
    ))
  );
}

export function canReadUnprompted(config: Config) {
  return (filePath: string): boolean =>
    getFileReadDefaultPermission(config, filePath) === 'allow';
}
