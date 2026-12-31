/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { realpathNearestExisting } from '../utils/paths.js';
import { hasShellBraceExpansion } from '../utils/shell-safety-rules.js';
import { getShellConfiguration, isWindows } from '../utils/shell-utils.js';
import { matchesCommandPattern } from './rule-parser.js';
import {
  collectDescendants,
  COMMANDS_THAT_OPEN_NO_FILES,
  extractCommandRules,
  getArgumentNodes,
  getCommandName,
  getShellReadContextChange,
  getWordValue,
  hasUnreadQuoting,
  isShellCommandReadOnlyASTInDirectory,
  parseShellCommand,
  SHELL_EXPANSION_TYPES,
} from '../utils/shellAstParser.js';

export type CanRead = (filePath: string, context?: 'leading-glob') => boolean;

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
  // On Windows, `where /R` lists a directory.
  ['where', null],
]);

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

/** If the name is a link, `..` leads to the parent of its target. */
const GOES_UP_AFTER_NAME =
  /(?:^|\/)(?!\.{1,2}(?:\/|$))[^/]+\/(?:.*\/)?\.\.(?:\/|$)/;

/** `.*` can match `..`. */
const WILDCARD_FOR_PARENT = /(?:^|\/)\.\.?[[*?]/;
const PARENT_DIRECTORY = /(?:^|\/)\.\.(?:\/|$)/;

/** Shells and programs on Windows disagree about what these paths name. */
const UNCLEAR_ON_WINDOWS = /[\\:]|^\/|(?:^|\/)\.\.(?:\/|$)/;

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

function canReadLeadingGlob(
  pattern: string,
  directories: string[],
  canRead: CanRead,
): boolean {
  // This check can only account for entries in the working directory.
  if (/[\\/]/.test(pattern) || pattern.includes('**')) return false;

  return directories.every((directory) => {
    try {
      // An unexpanded glob cannot be checked against file-specific rules.
      if (!canRead(directory, 'leading-glob')) return false;
      const entries = fs.readdirSync(directory, { withFileTypes: true });
      return entries.every((entry) => {
        if (entry.name.startsWith('-')) return false;
        if (!entry.isSymbolicLink()) return true;
        return canRead(
          fs.realpathSync.native(path.join(directory, entry.name)),
        );
      });
    } catch {
      return false;
    }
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
  canReadGlob: (pattern: string) => boolean,
): Word[] | null {
  const table = OPTION_TABLES.get(program);
  const refused = COMMANDS_WITHOUT_TABLE.get(program);
  if (!table && refused === undefined) return null;

  const operands: Word[] = [];
  let firstIsPattern = COMMANDS_WITH_PATTERN.has(program);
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
      if (
        (table || refused) &&
        word.wildcard &&
        /^[*?[]/.test(word.value) &&
        !canReadGlob(word.value)
      ) {
        return null;
      }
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
  if (firstIsPattern && operands[0] && !operands[0].wildcard) operands.shift();
  return operands;
}

/** Unlike `path.resolve`, this follows a link before `..`. */
function resolveStart(cwd: string): string {
  try {
    return fs.realpathSync.native(cwd);
  } catch {
    return realpathNearestExisting(cwd);
  }
}

function resolveIn(directories: string[], target: string): string[] {
  return directories.map((directory) =>
    realpathNearestExisting(path.resolve(directory, target)),
  );
}

/**
 * Whether the options of a read-only command are known and `canRead` accepts
 * every path it names. What cannot be resolved without running it fails.
 */
async function namesOnlyReadablePaths(
  command: string,
  cwd: string,
  canRead: CanRead,
  shell: string,
): Promise<boolean> {
  // A `cd` can fail or be skipped, so every directory stays possible.
  let directories = [resolveStart(cwd)];
  let mayHaveLogicalCwd = path.resolve(cwd) !== directories[0];
  const isReadable = ({ value, wildcard }: Word): boolean => {
    if (shell === 'bash' && /^\/dev\/(?:null|stdin)$/.test(value)) return true;
    if (
      GOES_UP_AFTER_NAME.test(value) ||
      (wildcard && WILDCARD_FOR_PARENT.test(value)) ||
      (isWindows() && UNCLEAR_ON_WINDOWS.test(value))
    ) {
      return false;
    }
    return resolveIn(directories, value).every((file) => canRead(file));
  };

  const tree = await parseShellCommand(command);
  try {
    for (const node of collectDescendants(
      tree.rootNode,
      new Set([
        'command',
        'file_redirect',
        'variable_assignment',
        ...SHELL_EXPANSION_TYPES,
      ]),
    )) {
      if (SHELL_EXPANSION_TYPES.has(node.type)) {
        if (node.text !== '$?') return false;
        continue;
      }
      if (node.type === 'variable_assignment') {
        // `HOME` or `PATH` would change what later commands read.
        if (!/^\w*[a-z]\w*\+?=/.test(node.text)) return false;
        continue;
      }

      const isCommand = node.type === 'command';
      const name = isCommand ? (getCommandName(node) ?? '') : '';
      const opensNoFiles = COMMANDS_THAT_OPEN_NO_FILES.has(name);
      const wordNodes = isCommand
        ? getArgumentNodes(node)
        : node.childrenForFieldName('destination');
      if (
        hasUnreadQuoting(node, wordNodes) ||
        (!opensNoFiles &&
          wordNodes.some(
            (word) =>
              collectDescendants(word, SHELL_EXPANSION_TYPES).length > 0,
          ))
      ) {
        return false;
      }
      const words = wordNodes.map(readWord);
      if (!words.every((word) => word !== null)) return false;

      if (!isCommand) {
        if (!words.every(isReadable)) return false;
        continue;
      }
      if (opensNoFiles) {
        if (!words.every((word) => !word.wildcard || isReadable(word))) {
          return false;
        }
        continue;
      }
      if (name === 'cd') {
        const [target] = words;
        if (
          words.length !== 1 ||
          !target ||
          target.wildcard ||
          target.value.startsWith('-') ||
          (mayHaveLogicalCwd && PARENT_DIRECTORY.test(target.value)) ||
          !isReadable(target)
        ) {
          return false;
        }
        const nextDirectories = resolveIn(directories, target.value);
        // Bash keeps the logical path after entering a linked directory.
        mayHaveLogicalCwd ||= nextDirectories.some(
          (directory, i) =>
            directory !== path.resolve(directories[i]!, target.value),
        );
        directories = [...new Set([...directories, ...nextDirectories])];
        if (directories.length > MAX_DIRECTORIES) return false;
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
        (pattern) => canReadLeadingGlob(pattern, directories, canRead),
      );
      const currentDirectory = { value: '.', wildcard: false };
      if (!operands || ![currentDirectory, ...operands].every(isReadable)) {
        return false;
      }
    }
    return true;
  } finally {
    tree.delete();
  }
}

/**
 * Whether a command may run without approval: it only reads, its options are
 * known, and `canRead` accepts every path it names.
 */
export async function isUnpromptedShellRead(
  command: string,
  cwd: string,
  canRead: CanRead,
): Promise<boolean> {
  if (!(await isShellCommandReadOnlyASTInDirectory(command, cwd))) return false;
  // The words are read as bash reads them. cmd and PowerShell give other
  // characters a meaning, such as `\`, `%`, `,` and `'`.
  const { shell } = getShellConfiguration();
  if (shell !== 'bash' && !/^[\w\s./"*?=|&~+-]*$/.test(command)) return false;

  const joined = command.replaceAll('\\\n', '');
  return (
    (await namesOnlyReadablePaths(command, cwd, canRead, shell)) &&
    (joined === command ||
      (await namesOnlyReadablePaths(joined, cwd, canRead, shell)))
  );
}

/**
 * Whether a read with directory context needs rules for all of its parts.
 */
export async function needsRuleForEveryPart(
  command: string,
  cwd: string,
  canRead: CanRead,
): Promise<boolean> {
  return (
    (await getShellReadContextChange(command)) === 'directory' &&
    (await isShellCommandReadOnlyASTInDirectory(command, cwd)) &&
    !(await isUnpromptedShellRead(command, cwd, canRead).catch(() => false))
  );
}

export async function hasReadOnlyShellPart(
  commands: readonly string[],
  cwd: string,
): Promise<boolean> {
  for (const command of commands) {
    if (await isShellCommandReadOnlyASTInDirectory(command, cwd)) return true;
  }
  return false;
}

export async function extractShellRules(
  commands: readonly string[],
): Promise<string[]> {
  const rules: string[] = [];
  for (const command of commands) {
    rules.push(...(await extractCommandRules(command)));
  }
  return rules;
}

export function unmatchedShellParts(
  commands: readonly string[],
  rules: readonly string[],
): string[] {
  return commands.filter(
    (command) => !rules.some((rule) => matchesCommandPattern(rule, command)),
  );
}
