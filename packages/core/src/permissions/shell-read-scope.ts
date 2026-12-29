/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CompoundCommandSegment } from './rule-parser.js';
import { isNodeError } from '../utils/errors.js';
import { hasShellBraceExpansion } from '../utils/shell-safety-rules.js';
import {
  getShellConfiguration,
  isWindows,
  type ShellType,
} from '../utils/shell-utils.js';
import {
  collectDescendants,
  getArgumentNodes,
  getCommandName,
  getWordValue,
  hasUnreadQuoting,
  isShellCommandReadOnlyASTInDirectory,
  parseShellCommand,
  SHELL_EXPANSION_TYPES,
} from '../utils/shellAstParser.js';

/**
 * - `flag`: takes no value, or a long option takes one only after `=`.
 * - `attached`: takes a value only in the same word, so the next word is an
 *   operand.
 * - `text`, `file`: takes a value in the same word or as the next word.
 */
type OptionKind = 'flag' | 'attached' | 'text' | 'file';
type OptionTable = ReadonlyMap<string, OptionKind>;

/** `-ab` in a list stands for the two options `-a` and `-b`. */
function options(lists: Partial<Record<OptionKind, string>>): OptionTable {
  const table = new Map<string, OptionKind>();
  for (const [kind, list] of Object.entries(lists)) {
    for (const entry of list.split(/\s+/)) {
      const names = entry.startsWith('--')
        ? [entry]
        : [...entry.slice(1)].map((letter) => `-${letter}`);
      for (const name of names) table.set(name, kind as OptionKind);
    }
  }
  return table;
}

const GREP = options({
  flag: `-EFGPivwxcLlqsoHhbnZTUarIzu0123456789
    --extended-regexp --fixed-strings --basic-regexp --perl-regexp
    --ignore-case --no-ignore-case --invert-match --word-regexp --line-regexp
    --count --color --colour --files-without-match --files-with-matches
    --quiet --silent --no-messages --only-matching --with-filename
    --no-filename --byte-offset --line-number --null --text --recursive
    --line-buffered --initial-tab --null-data --binary --context`,
  text: `-eABCmDd --regexp --max-count --after-context --before-context
    --include --exclude --exclude-dir --label --binary-files --devices
    --directories`,
  file: '-f --file --exclude-from',
});

const RIPGREP = options({
  flag: `-FivwxclnNoHIqsSPpUau.0
    --fixed-strings --ignore-case --invert-match --word-regexp --line-regexp
    --count --count-matches --files --files-with-matches
    --files-without-match --line-number --no-line-number --only-matching
    --with-filename --no-filename --heading --no-heading --quiet
    --no-messages --smart-case --case-sensitive --pcre2 --pretty --multiline
    --multiline-dotall --text --unrestricted --hidden --no-hidden --no-ignore
    --no-ignore-vcs --no-ignore-parent --no-ignore-global --null --json
    --stats --trim --vimgrep --column --no-column --type-list
    --line-buffered --passthru --no-config --crlf --one-file-system`,
  text: `-eABCmgtTjrMEd --regexp --after-context --before-context --context
    --max-count --glob --iglob --type --type-not --type-add --threads
    --replace --max-columns --encoding --max-depth --max-filesize --color
    --colors --sort --sortr --engine --context-separator`,
  file: '-f --file --ignore-file',
});

const GIT_DIFF_FLAGS = `-pusRabwWzc
  --patch --no-patch --raw --stat --numstat --shortstat --dirstat --summary
  --name-only --name-status --color --no-color --word-diff --color-words
  --check --full-index --binary --abbrev --no-abbrev --no-renames
  --find-renames --find-copies --ignore-space-at-eol --ignore-space-change
  --ignore-all-space --ignore-blank-lines --function-context --text
  --no-ext-diff --no-textconv --minimal --patience --histogram --cached
  --staged --merge-base --no-index --exit-code --quiet --compact-summary
  --pickaxe-all --pickaxe-regex --relative --no-prefix --cc
  --combined-all-paths --submodule --unified`;
const GIT_DIFF_TEXT = `-GS --diff-filter --stat-width --diff-algorithm
  --inter-hunk-context --src-prefix --dst-prefix`;
const GIT_DIFF_ATTACHED = '-MCBXlU';

const GIT_LOG = options({
  flag: `${GIT_DIFF_FLAGS} -migEFP0123456789
    --oneline --decorate --no-decorate --graph --all --branches --tags
    --remotes --follow --no-merges --merges --first-parent --reverse
    --topo-order --date-order --author-date-order --abbrev-commit
    --no-abbrev-commit --pretty --format --date --walk-reflogs
    --regexp-ignore-case --extended-regexp --fixed-strings --perl-regexp
    --invert-grep --all-match --left-right --cherry-pick --cherry-mark
    --cherry --left-only --right-only --boundary --full-history
    --simplify-merges --ancestry-path --show-pulls --no-notes --notes
    --no-walk --source --relative-date --parents --children`,
  text: `${GIT_DIFF_TEXT} -Ln --max-count --skip --since --after --until
    --before --author --committer --grep --glob --exclude`,
  attached: GIT_DIFF_ATTACHED,
});

/**
 * The accepted options of every command that has an option which names a file
 * or makes a directory walk follow links. An option that is missing here only
 * costs a prompt. Left out on purpose are those that read file names from a
 * list or follow links (`--files0-from`, `grep -R`, `rg -L`, `du -L`).
 */
const OPTION_TABLES: ReadonlyMap<string, OptionTable> = new Map([
  ['grep', GREP],
  ['rg', RIPGREP],
  ['ripgrep', RIPGREP],
  [
    'sort',
    options({
      flag: `-bdfgiMhnRrVcCmsuz
        --ignore-leading-blanks --dictionary-order --ignore-case
        --general-numeric-sort --ignore-nonprinting --month-sort
        --human-numeric-sort --numeric-sort --reverse --version-sort --check
        --merge --stable --unique --zero-terminated --debug`,
      text: '-ktS --key --field-separator --buffer-size --parallel --sort',
    }),
  ],
  [
    'sed',
    options({
      flag: `-nErsuz --quiet --silent --regexp-extended --separate --unbuffered
        --null-data --posix --debug`,
      text: '-e --expression',
    }),
  ],
  ['awk', options({ text: '-Fv' })],
  [
    'du',
    options({
      flag: `-abcDhHklmPsSx0 --all --apparent-size --bytes --total
        --human-readable --si --summarize --separate-dirs --one-file-system
        --null --time`,
      text: `-dBt --max-depth --block-size --threshold --exclude --time-style`,
    }),
  ],
  [
    'wc',
    options({
      flag: '-clmLw --bytes --chars --lines --words --max-line-length',
      text: '--total',
    }),
  ],
  [
    'tree',
    options({
      flag: `-adfxCAStDhpugsnFNqQriJXv --noreport --dirsfirst --filesfirst
        --prune --gitignore --du --si --inodes --device --metafirst
        --matchdirs --ignore-case`,
      text: '-LIPH --charset --filelimit --timefmt --sort',
    }),
  ],
  ['git --version', options({})],
  [
    'git diff',
    options({
      flag: GIT_DIFF_FLAGS,
      text: GIT_DIFF_TEXT,
      attached: GIT_DIFF_ATTACHED,
    }),
  ],
  ['git log', GIT_LOG],
  ['git show', GIT_LOG],
  [
    'git status',
    options({
      flag: `-sbvz --short --branch --porcelain --long --verbose --show-stash
        --ahead-behind --no-ahead-behind --untracked-files --ignored
        --ignore-submodules --renames --no-renames --column --no-column`,
      attached: '-u',
    }),
  ],
  [
    'git grep',
    options({
      flag: `-EFGPiIvwxcLlqonhHpWar0123456789
        --cached --untracked --no-index --extended-regexp --fixed-strings
        --basic-regexp --perl-regexp --ignore-case --invert-match
        --word-regexp --count --files-with-matches --files-without-match
        --name-only --quiet --only-matching --line-number --column --heading
        --break --show-function --function-context --full-name --color
        --no-color --text --recursive --recurse-submodules --and --or --not
        --all-match --exclude-standard --no-exclude-standard --null`,
      text: `-eABCm --after-context --before-context --context --max-count
        --max-depth --threads`,
      file: '-f',
    }),
  ],
  [
    'git blame',
    options({
      flag: `-swebtlfnpck --root --show-stats --porcelain --line-porcelain
        --incremental --show-name --show-number --show-email --abbrev
        --color-lines --color-by-age --date`,
      text: '-L',
      attached: '-MC',
    }),
  ],
  [
    'git ls-files',
    options({
      flag: `-cdmosiukztvf --cached --deleted --modified --others --stage
        --ignored --unmerged --killed --directory --no-empty-directory
        --exclude-standard --error-unmatch --full-name --recurse-submodules
        --abbrev --eol --deduplicate --debug`,
      text: '-x --exclude --format --with-tree',
      file: '-X --exclude-from',
    }),
  ],
  [
    'git branch',
    options({
      flag: `-avrliq --all --list --remotes --show-current --contains
        --no-contains --merged --no-merged --verbose --color --no-color
        --column --no-column --ignore-case --abbrev --no-abbrev --points-at`,
      text: '--sort --format',
    }),
  ],
  [
    'git rev-parse',
    options({
      flag: `-q --verify --quiet --short --abbrev-ref --symbolic
        --symbolic-full-name --show-toplevel --git-dir --git-common-dir
        --absolute-git-dir --is-inside-work-tree --is-inside-git-dir
        --is-bare-repository --show-cdup --show-prefix
        --show-superproject-working-tree --is-shallow-repository
        --show-object-format --all --branches --tags --remotes`,
      text: '--git-path',
    }),
  ],
  [
    'git describe',
    options({
      flag: `--tags --all --always --long --dirty --broken --contains --debug
        --exact-match --first-parent --abbrev`,
      text: '--match --exclude --candidates',
    }),
  ],
  [
    'git cat-file',
    options({
      flag: `-tspe --batch-check --batch --batch-all-objects --follow-symlinks
        --allow-unknown-type`,
    }),
  ],
  ['git remote', options({ flag: '-v --verbose --all --push' })],
]);

/**
 * Commands that need no table. An option of theirs asks only if it matches:
 * it makes the command follow links, or names further paths by itself.
 */
const COMMANDS_WITHOUT_TABLE: ReadonlyMap<string, RegExp | null> = new Map([
  ['cat', null],
  ['column', null],
  ['cut', null],
  ['df', null],
  ['find', /[L./]|^-(?:files0|follow$)/],
  ['head', null],
  ['ls', /^(?:-[^-]*L|--de)/],
  ['stat', null],
  ['tail', null],
  ['uniq', null],
]);

const COMMANDS_THAT_OPEN_NO_FILES = new Set(
  'basename dirname echo printf ps pwd where which whoami'.split(' '),
);

/** Their first operand is a pattern or program, unless an option gives it. */
const COMMANDS_WITH_PATTERN = new Set([
  'awk',
  'git grep',
  'grep',
  'rg',
  'ripgrep',
  'sed',
]);
const OPTION_REPLACING_PATTERN =
  /^(?:-[ef]|--(?:regexp|file|files|expression|type-list))$/;

/** Each `cd` can double the directories that a relative path is tried from. */
const MAX_DIRECTORIES = 32;
const MAX_LINK_HOPS = 32;

const SEPARATOR = process.platform === 'win32' ? /[\\/]/ : '/';

interface Word {
  value: string;
  /** May hold an unquoted wildcard, which the shell expands. */
  wildcard: boolean;
}

/** Returns null for a brace list, `~user` and the like. */
function readWord(node: Parameters<typeof getWordValue>[0]): Word | null {
  const { text, type } = node;
  const quoted = type.endsWith('string');
  if (!quoted && (hasShellBraceExpansion(text) || /^~[^/]/.test(text))) {
    return null;
  }
  const value = getWordValue(node);
  return {
    value: text.startsWith('~') ? os.homedir() + value.slice(1) : value,
    wildcard: !quoted && /[[*?]/.test(text),
  };
}

function hasWindowsNetworkOrDevicePrefix(filePath: string): boolean {
  return /^[\\/]{2}/.test(filePath) || /^\\\?\?\\/.test(filePath);
}

/** Programs on Windows disagree about `..` after a link, as in `link\..\x`. */
const GOES_UP_AFTER_NAME =
  /(?:^|[\\/])(?!\.{1,2}[\\/])[^\\/]+[\\/]+(?:\.[\\/]+)*\.\.(?:[\\/]|$)/;

/** `outer` counts the links of the whole lookup, also those inside targets. */
function resolveLocalWindowsPath(
  filePath: string,
  outer?: { links: number },
): string | null {
  if (hasWindowsNetworkOrDevicePrefix(filePath)) return null;
  const absolutePath = path.resolve(filePath);
  const { root } = path.parse(absolutePath);
  if (hasWindowsNetworkOrDevicePrefix(root)) return null;

  const followed = outer ?? { links: 0 };
  // Inspect each link before following it. A realpath call can open a
  // network share before the permission manager gets to decide.
  let current = root;
  for (const part of absolutePath.slice(root.length).split(SEPARATOR)) {
    current = path.join(current, part);
    try {
      const entry = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!entry && outer) return null;
      if (!entry?.isSymbolicLink()) continue;
      if (++followed.links > MAX_LINK_HOPS) return null;
      const target = fs.readlinkSync(current);
      if (
        hasWindowsNetworkOrDevicePrefix(target) ||
        GOES_UP_AFTER_NAME.test(target)
      )
        return null;
      const resolved = resolveLocalWindowsPath(
        path.resolve(path.dirname(current), target),
        followed,
      );
      if (resolved === null) return null;
      current = resolved;
    } catch {
      return null;
    }
  }
  return current;
}

export function canInspectShellDirectory(directory: string): boolean {
  return !isWindows() || resolveLocalWindowsPath(directory) !== null;
}

function resolveShellPath(filePath: string): string | null {
  if (isWindows()) return resolveLocalWindowsPath(filePath);
  try {
    return fs.realpathSync.native(filePath);
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') return null;
  }

  // Only fall back for a missing entry. A dangling link still exists for lstat.
  try {
    fs.lstatSync(filePath);
    return null;
  } catch (error) {
    return isNodeError(error) && error.code === 'ENOENT' ? filePath : null;
  }
}

/** Follows links in the order of the operating system: before each `..`. */
function followLinks(directory: string, target: string): string | null {
  if (isWindows() && hasWindowsNetworkOrDevicePrefix(target)) return null;
  const { root } = path.parse(target);
  if (root && !path.isAbsolute(target)) return null;
  let current = root
    ? path.resolve(directory, root)
    : resolveShellPath(directory);
  for (const part of target.slice(root.length).split(SEPARATOR)) {
    if (current === null) return null;
    current = resolveShellPath(path.join(current, part));
  }
  return current;
}

function isSameDirectory(cwd: string, logicalCwd: string): boolean {
  try {
    const cwdStat = fs.statSync(cwd);
    const logicalStat = fs.statSync(logicalCwd);
    return cwdStat.dev === logicalStat.dev && cwdStat.ino === logicalStat.ino;
  } catch {
    return false;
  }
}

function hasInheritedSearchOptions(
  program: 'grep' | 'rg' | 'ripgrep',
): boolean {
  const windows = isWindows();
  return Object.entries(process.env).some(([name, value]) => {
    const key = windows ? name.toUpperCase() : name;
    if (program === 'grep') {
      return key === 'POSIXLY_CORRECT' || (key === 'GREP_OPTIONS' && !!value);
    }
    return key === 'RIPGREP_CONFIG_PATH' && !!value;
  });
}

/**
 * Splits off the operands of a command. Returns null for an option that is
 * not accepted, or one whose file is not readable.
 */
function readOperands(
  program: string,
  words: Word[],
  isReadable: (word: Word) => boolean,
): Word[] | null {
  const table = OPTION_TABLES.get(program);
  const refused = COMMANDS_WITHOUT_TABLE.get(program);
  if (!table && refused === undefined) return null;
  if (program === 'grep' && hasInheritedSearchOptions(program)) return null;

  const operands: Word[] = [];
  let firstIsPattern = COMMANDS_WITH_PATTERN.has(program);
  let noConfig = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    // Most programs on macOS, and `awk` everywhere, take no options after the
    // first operand and open these words as files.
    if (
      operands.length > 0 &&
      word.value.startsWith('-') &&
      !isReadable(word)
    ) {
      return null;
    }
    if (word.value === '--') {
      operands.push(...words.slice(i + 1));
      break;
    }
    if (!word.value.startsWith('-') || word.value === '-') {
      operands.push(word);
      continue;
    }
    if (!table) {
      if (word.wildcard || refused?.test(word.value)) return null;
      continue;
    }

    const isLong = word.value.startsWith('--');
    const nameEnd = isLong ? word.value.search(/=|$/) : 2;
    const name = word.value.slice(0, nameEnd);
    const kind = table.get(name);
    if (!kind) return null;
    if (word.value === '--no-config') noConfig = true;
    if (OPTION_REPLACING_PATTERN.test(name)) firstIsPattern = false;
    const attached = word.value.slice(isLong ? nameEnd + 1 : nameEnd);
    if (kind === 'attached') continue;
    if (kind === 'flag') {
      // `-nf../x` hides a file behind the flag `-n`.
      if (
        !isLong &&
        [...attached].some((letter) => table.get(`-${letter}`) !== 'flag')
      ) {
        return null;
      }
      continue;
    }

    if (word.value.length > nameEnd) {
      if (kind === 'file' && !isReadable({ ...word, value: attached })) {
        return null;
      }
      continue;
    }
    const value = words[++i];
    // A wildcard can turn into several words, of which only one is the value.
    if (!value || value.wildcard) return null;
    // After the first operand, the value can be a file too.
    if ((kind === 'file' || operands.length > 0) && !isReadable(value)) {
      return null;
    }
  }
  if (
    (program === 'rg' || program === 'ripgrep') &&
    !noConfig &&
    hasInheritedSearchOptions(program)
  ) {
    return null;
  }
  if (firstIsPattern && operands[0] && !operands[0].wildcard) operands.shift();
  return operands;
}

// Only direct parameter references and these value-only forms keep the
// directory and shell environment known for later unmatched operations.
const READ_ONLY_PARAMETER_OPERATORS = new Set([
  '}',
  '-',
  ':-',
  '+',
  ':+',
  '?',
  ':?',
  '#',
  '##',
  '%',
  '%%',
]);

interface CommandRange {
  start: number;
  end: number;
}

/**
 * Whether the options of a read-only command are known and every path it
 * names passes `canRead`. What cannot be resolved without running the command
 * fails.
 */
async function namesOnlyReadablePaths(
  command: string,
  cwd: string,
  canRead: (filePath: string) => boolean,
  shell: ShellType,
  allowedRanges: readonly CommandRange[],
): Promise<boolean> {
  const tree = await parseShellCommand(command);
  try {
    const { rootNode } = tree;
    const operations = collectDescendants(
      rootNode,
      new Set(['command', 'file_redirect', ...SHELL_EXPANSION_TYPES]),
    );
    // A variable can change what a command reads (`HOME`), or which program
    // runs (`PATH`).
    if (
      operations.some(({ type }) => !SHELL_EXPANSION_TYPES.has(type)) &&
      collectDescendants(rootNode, new Set(['variable_assignment'])).length > 0
    ) {
      return false;
    }

    const windows = isWindows();
    const windowsBash = windows && shell === 'bash';
    let inheritedPwd = shell === 'bash' ? process.env['PWD'] : undefined;
    // A `cd` can fail or be skipped. Null means a permitted `cd` could have
    // taken us to a directory that we cannot determine from the command.
    let directories: string[] | null = [cwd];
    const canResolve = ({ value, wildcard }: Word): boolean => {
      // MSYS resolves rooted paths through its own mount table.
      if (windowsBash && (path.isAbsolute(value) || /^[A-Za-z]:/.test(value))) {
        return false;
      }
      if (windows && !windowsBash && /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value)) {
        return false;
      }
      // `*/..` leaves what the wildcard matched, and `.*` can match `..`.
      if (
        wildcard &&
        /[[*?][^]*\/\.\.(?:\/|$)|(?:^|\/)\.\.?[[*?]/.test(value)
      ) {
        return false;
      }
      return true;
    };
    const isReadable = (word: Word): boolean =>
      directories !== null &&
      canResolve(word) &&
      ((!windows && /^\/dev\/(?:null|stdin)$/.test(word.value)) ||
        directories.every((directory) => {
          const filePath = followLinks(directory, word.value);
          return filePath !== null && canRead(filePath);
        }));
    const currentDirectory = { value: '.', wildcard: false };

    const resolveDirectoryChange = (
      target: Word | null | undefined,
      covered: boolean,
    ): string[] | null => {
      if (
        !directories ||
        !target ||
        target.value.startsWith('-') ||
        target.wildcard ||
        !canResolve(target) ||
        // Bash can look up a relative name in CDPATH.
        (process.env['CDPATH'] && !/^(?:\/|\.\.?(?:\/|$))/.test(target.value))
      ) {
        return null;
      }
      let origins = directories;
      // Bash keeps an inherited logical PWD when it names the launch directory.
      if (
        inheritedPwd &&
        inheritedPwd !== cwd &&
        path.isAbsolute(inheritedPwd)
      ) {
        if (windowsBash) return null;
        if (isSameDirectory(cwd, inheritedPwd)) {
          origins = [...origins, inheritedPwd];
        }
      }
      const nextDirectories = new Set(origins);
      for (const directory of origins) {
        const resolved = followLinks(directory, target.value);
        if (resolved === null || (!covered && !canRead(resolved))) return null;
        // Bash drops `link/..` if the resulting directory exists.
        nextDirectories.add(path.resolve(directory, target.value));
        nextDirectories.add(resolved);
      }
      return nextDirectories.size > MAX_DIRECTORIES
        ? null
        : [...nextDirectories];
    };

    let allowedIndex = 0;
    let allowed = allowedRanges[allowedIndex];
    for (const node of operations) {
      while (allowed && allowed.end <= node.startIndex) {
        allowed = allowedRanges[++allowedIndex];
      }
      // A rule can cover only operations wholly inside its source segment.
      const covered =
        allowed !== undefined &&
        allowed.start <= node.startIndex &&
        node.endIndex <= allowed.end;
      if (SHELL_EXPANSION_TYPES.has(node.type)) {
        const parameter = node.child(1)?.type;
        const readsParameter =
          node.type === 'simple_expansion' ||
          (node.type === 'expansion' &&
            (parameter === 'variable_name' ||
              parameter === 'special_variable_name') &&
            READ_ONLY_PARAMETER_OPERATORS.has(node.child(2)?.type ?? ''));
        if (node.text !== '$?' && (!covered || !readsParameter)) {
          return false;
        }
        continue;
      }

      const isCommand = node.type === 'command';
      const name = isCommand ? (getCommandName(node) ?? '') : '';
      // The rule covers operands of this operation. Directory changes still
      // have to be resolved because they affect later operations.
      if (covered && name !== 'cd') continue;

      const wordNodes = isCommand
        ? getArgumentNodes(node)
        : node.childrenForFieldName('destination');
      const unreadableWords =
        hasUnreadQuoting(node, wordNodes) ||
        (name !== 'echo' &&
          wordNodes.some(
            (word) =>
              collectDescendants(word, SHELL_EXPANSION_TYPES).length > 0,
          ));
      const words = unreadableWords ? null : wordNodes.map(readWord);
      if (name === 'cd') {
        directories = resolveDirectoryChange(
          words?.length === 1 ? words[0] : null,
          covered,
        );
        inheritedPwd = undefined;
        if (directories === null && !covered) return false;
        continue;
      }
      if (!words || !words.every((word) => word !== null)) return false;
      if (!isCommand) {
        if (!words.every(isReadable)) return false;
        continue;
      }

      if (COMMANDS_THAT_OPEN_NO_FILES.has(name)) {
        if (!words.every((word) => !word.wildcard || isReadable(word))) {
          return false;
        }
        continue;
      }

      // An awk program can add input files through these.
      if (name === 'awk' && words.some(({ value }) => /ARG[CV]/.test(value))) {
        return false;
      }
      const isGit = name === 'git';
      const operands = readOperands(
        isGit ? `git ${words[0]?.value}` : name,
        isGit ? words.slice(1) : words,
        isReadable,
      );
      if (!operands || ![currentDirectory, ...operands].every(isReadable)) {
        return false;
      }
    }
    return true;
  } finally {
    tree.delete();
  }
}

function joinedAllowedRanges(
  command: string,
  allowedRanges: readonly CommandRange[],
): CommandRange[] {
  const continuations = command.matchAll(/\\\n/g);
  let next = continuations.next();
  let removed = 0;
  const joinedIndex = (index: number): number => {
    while (!next.done && next.value.index + 2 <= index) {
      removed += 2;
      next = continuations.next();
    }
    const insidePair = !next.done && next.value.index + 1 === index;
    return index - removed - Number(insidePair);
  };

  return allowedRanges.map(({ start, end }) => ({
    start: joinedIndex(start),
    end: joinedIndex(end),
  }));
}

/**
 * Whether a command may run without approval: it only reads, its options are
 * known, and paths outside rule-approved segments pass `canRead`.
 */
export async function isUnpromptedShellRead(
  command: string,
  cwd: string,
  canRead: (filePath: string) => boolean,
  allowedSegments: readonly CompoundCommandSegment[] = [],
): Promise<boolean> {
  if (!canInspectShellDirectory(cwd)) return false;
  if (!(await isShellCommandReadOnlyASTInDirectory(command, cwd))) return false;
  // The words are read as bash reads them. cmd and PowerShell give other
  // characters a meaning, such as `\`, `%`, `,` and `'`.
  const { shell } = getShellConfiguration();
  if (shell !== 'bash' && !/^[\w\s./"*?=|&~+-]*$/.test(command)) {
    return false;
  }
  const allowedRanges = allowedSegments.map(({ startIndex, command }) => ({
    start: startIndex,
    end: startIndex + command.length,
  }));
  if (
    !(await namesOnlyReadablePaths(command, cwd, canRead, shell, allowedRanges))
  ) {
    return false;
  }
  if (!command.includes('\\\n')) return true;

  const joined = command.replaceAll('\\\n', '');
  return namesOnlyReadablePaths(
    joined,
    cwd,
    canRead,
    shell,
    joinedAllowedRanges(command, allowedRanges),
  );
}
