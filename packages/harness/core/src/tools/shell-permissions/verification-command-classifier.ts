/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getPowerShellCommands } from './powerShellCommands.js';
import { scanShellShape } from './shellCommandAnalysis.js';
import {
  normalizeCommand,
  parseCommandDetails,
  type ParsedCommandDetail,
} from '../../utils/shell-utils.js';

export const VERIFICATION_COMMAND_CLASSIFIER_VERSION =
  'verification_command_v1';

export type VerificationType =
  | 'test'
  | 'build'
  | 'lint'
  | 'typecheck'
  | 'mixed'
  | 'none';

export interface VerificationCommandClassification {
  type: VerificationType;
  commandCount: number;
  /**
   * Whether a single process exit code can be attributed to a single command:
   * no top-level separator (`&& || ; \n | |& &`) and no nested execution
   * (`$()`, backticks, process substitution, subshell).
   */
  exitCodeAttributable: boolean;
  version: typeof VERIFICATION_COMMAND_CLASSIFIER_VERSION;
}

type ConcreteVerificationType = Exclude<VerificationType, 'mixed' | 'none'>;

/** Executables whose bare invocation already identifies the verification. */
const BARE_COMMANDS: Record<string, ConcreteVerificationType> = {
  pytest: 'test',
  jest: 'test',
  vitest: 'test',
  mocha: 'test',
  ava: 'test',
  ctest: 'test',
  phpunit: 'test',
  rspec: 'test',
  ninja: 'build',
  eslint: 'lint',
  stylelint: 'lint',
  shellcheck: 'lint',
  pylint: 'lint',
  flake8: 'lint',
  'golangci-lint': 'lint',
  rubocop: 'lint',
  mypy: 'typecheck',
  pyright: 'typecheck',
  basedpyright: 'typecheck',
};

/** Executables identified by their first positional subcommand. */
const SUBCOMMANDS: Record<
  string,
  Record<string, ConcreteVerificationType>
> = {
  go: { test: 'test', build: 'build', vet: 'lint' },
  cargo: { test: 'test', build: 'build', clippy: 'lint' },
  dotnet: { test: 'test', build: 'build' },
  make: { test: 'test', build: 'build' },
  cmake: { '--build': 'build' },
  ruff: { check: 'lint' },
  biome: { check: 'lint', lint: 'lint' },
  flow: { check: 'typecheck' },
};

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

/** Script names matched as `<name>` or `<name>:<variant>`. */
const SCRIPT_PREFIXES: Record<string, ConcreteVerificationType> = {
  test: 'test',
  build: 'build',
  lint: 'lint',
  typecheck: 'typecheck',
};

/** Script names matched exactly, with no `:<variant>` form. */
const SCRIPT_ALIASES: Record<string, ConcreteVerificationType> = {
  'type-check': 'typecheck',
  'check-types': 'typecheck',
};

function classifyTsc(
  args: readonly string[],
  name: string,
): ConcreteVerificationType | undefined {
  if (args.includes('--noemit') || args.includes('--no-emit')) {
    return 'typecheck';
  }
  return name === 'tsc' && args.includes('-b') ? 'build' : undefined;
}

function classifyPythonModule(
  args: readonly string[],
): ConcreteVerificationType | undefined {
  if (args[0] !== '-m') return undefined;
  return args[1] === 'pytest' || args[1] === 'unittest' ? 'test' : undefined;
}

function classifyMaven(
  args: readonly string[],
): ConcreteVerificationType | undefined {
  if (args.includes('test')) return 'test';
  return args.includes('package') ? 'build' : undefined;
}

function classifyGradle(
  args: readonly string[],
): ConcreteVerificationType | undefined {
  if (args.some((arg) => arg === 'test' || arg.endsWith(':test'))) {
    return 'test';
  }
  return args.some((arg) => arg === 'build' || arg === 'assemble')
    ? 'build'
    : undefined;
}

/**
 * Executables whose argument shape is too irregular for the tables above. This
 * is also what feeds the name hint regex, so a tool added here is never gated
 * out before the parse runs.
 */
const IRREGULAR_COMMANDS: Record<
  string,
  (
    args: readonly string[],
    name: string,
  ) => ConcreteVerificationType | undefined
> = {
  tsc: classifyTsc,
  'vue-tsc': classifyTsc,
  python: classifyPythonModule,
  python3: classifyPythonModule,
  mvn: classifyMaven,
  mvnw: classifyMaven,
  gradle: classifyGradle,
  gradlew: classifyGradle,
  prettier: (args) => (args.includes('--check') ? 'lint' : undefined),
};

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;

/**
 * Cheap gate in front of the tree-sitter parse. Every non-`none` result needs
 * the normalized basename of some segment to appear in one of the tables
 * above, so a command mentioning none of those names cannot classify — and the
 * parse (a fresh WASM parser per call) can be skipped entirely. The `[^\w-]`
 * boundaries admit path prefixes (`./node_modules/.bin/vitest`), quotes, and
 * the `.exe`/`.cmd` suffixes that normalization strips.
 */
const VERIFICATION_NAME_HINT_RE = new RegExp(
  `(?:^|[^\\w-])(?:${[
    ...Object.keys(BARE_COMMANDS),
    ...Object.keys(SUBCOMMANDS),
    ...PACKAGE_MANAGERS,
    ...Object.keys(IRREGULAR_COMMANDS),
  ]
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
    .join('|')})(?:$|[^\\w-])`,
  'iu',
);

export function classifyVerificationCommand(
  command: string,
  shell: 'bash' | 'powershell' = 'bash',
): VerificationCommandClassification {
  // Callers only consult `exitCodeAttributable` once a type is known, so the
  // `none` result skips the shell scan along with the parse.
  const none: VerificationCommandClassification = {
    type: 'none',
    commandCount: 0,
    exitCodeAttributable: false,
    version: VERIFICATION_COMMAND_CLASSIFIER_VERSION,
  };

  if (shell === 'powershell') {
    const parsed = getPowerShellCommands(command);
    if (!parsed) return none;
    const matches = parsed.commands.flatMap(({ name, args }) => {
      const type = classifyCommand(name, args);
      return type ? [type] : [];
    });
    const types = new Set(matches);
    return types.size === 0
      ? none
      : {
          type: types.size === 1 ? [...types][0]! : 'mixed',
          commandCount: matches.length,
          exitCodeAttributable: parsed.exitCodeAttributable,
          version: VERIFICATION_COMMAND_CLASSIFIER_VERSION,
        };
  }
  if (!VERIFICATION_NAME_HINT_RE.test(command)) return none;
  const parsed = parseCommandDetails(command, 'bash');
  if (!parsed || parsed.hasError) return none;

  const matches = parsed.details.flatMap((detail) => {
    const { name, args } = unwrapCommand(detail);
    const type = classifyCommand(name, args);
    return type ? [type] : [];
  });
  const types = new Set(matches);
  if (types.size === 0) return none;

  const features = scanShellShape(command).features;
  return {
    type: types.size === 1 ? [...types][0]! : 'mixed',
    commandCount: matches.length,
    exitCodeAttributable:
      !features.hasTopLevelSeparator && !features.hasNestedExecution,
    version: VERIFICATION_COMMAND_CLASSIFIER_VERSION,
  };
}

/**
 * Strip `env`/`command`/`npx`/`bunx`/`pnpm exec`/`yarn dlx` wrappers, and
 * normalize the name and arguments exactly once for the classifier.
 */
function unwrapCommand(detail: ParsedCommandDetail): {
  name: string;
  args: readonly string[];
} {
  const argv = (detail.args ?? []).map((arg) => stripQuotes(arg).toLowerCase());
  let name = normalizeExecutable(detail.name);
  let start = 0;

  for (;;) {
    if (name === 'env') {
      while (
        start < argv.length &&
        (argv[start]!.startsWith('-') || ENV_ASSIGNMENT_RE.test(argv[start]!))
      ) {
        start++;
      }
    } else if (name === 'command' || name === 'npx' || name === 'bunx') {
      while (start < argv.length && argv[start]!.startsWith('-')) start++;
    } else if (
      (name === 'pnpm' && argv[start] === 'exec') ||
      (name === 'yarn' && argv[start] === 'dlx')
    ) {
      start++;
      while (start < argv.length && argv[start]!.startsWith('-')) start++;
    } else {
      break;
    }
    name = normalizeExecutable(argv[start] ?? '');
    start++;
  }

  return { name, args: argv.slice(start) };
}

function classifyCommand(
  name: string,
  args: readonly string[],
): ConcreteVerificationType | undefined {
  const script = classifyPackageScript(name, args);
  if (script) return script;

  const bare = BARE_COMMANDS[name];
  if (bare) return bare;

  const subcommand = args[0] ? SUBCOMMANDS[name]?.[args[0]] : undefined;
  if (subcommand) return subcommand;

  return IRREGULAR_COMMANDS[name]?.(args, name);
}

function classifyPackageScript(
  name: string,
  args: readonly string[],
): ConcreteVerificationType | undefined {
  if (!PACKAGE_MANAGERS.has(name)) return undefined;
  const script =
    args[0] === 'run' || args[0] === 'run-script' ? args[1] : args[0];
  if (!script || script.startsWith('-')) return undefined;
  return SCRIPT_PREFIXES[script.split(':', 1)[0]!] ?? SCRIPT_ALIASES[script];
}

function normalizeExecutable(value: string): string {
  return normalizeCommand(stripQuotes(value)).replace(/\.cmd$/u, '');
}

function stripQuotes(value: string): string {
  return value.replace(/^['"]|['"]$/gu, '');
}
