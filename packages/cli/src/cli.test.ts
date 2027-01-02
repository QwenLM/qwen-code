/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Argv } from 'yargs';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FatalError } from '@qwen-code/qwen-code-core/utils/errors.js';
import {
  getServeHost,
  resetServeHost,
  type ServeHost,
} from '@qwen-code/serve/host.js';
import { registerMcpPrefixTests } from './cli.mcp-prefix.test-utils.js';
import { AlreadyReportedError } from './utils/errors.js';
import { cliServeHost } from './serve-host.js';
import { CHECKED_NODE_VERSION_ENV } from './utils/env-provenance.js';
import { exitAfterStdout } from './utils/flush-stdout.js';
import { UPDATE_COMPLETE_EXIT_CODE } from './utils/processUtils.js';
import { TOP_LEVEL_HELP_OPTIONS } from './config/top-level-options.js';
import { serveCommandMetadata } from '@qwen-code/serve/support/commands/serve-command-metadata.js';
import { commandMetadata } from './commands/command-metadata.js';
import {
  MCP_COMMANDS,
  TOP_LEVEL_COMMANDS,
  handleCriticalError,
  isExpectedPtyRaceError,
  resolveBootstrapRoute,
  runCliEntry,
  runCliEntryPoint,
  stampCliEntryEnv,
} from './cli.js';

const mocks = vi.hoisted(() => ({
  main: vi.fn(),
  tryRunServeFastPath: vi.fn(),
  installBundledChunkResolver: vi.fn(),
  initStartupProfiler: vi.fn(),
  initializeAcpStartupProfiler: vi.fn(),
  markAcpStartup: vi.fn(),
  initCpuProfiler: vi.fn(),
  mcpHandler: vi.fn(),
  mcpBuilder: vi.fn(),
  memoryHandler: vi.fn(),
  memoryImportHandler: vi.fn(),
  mcpListHandler: vi.fn(),
  mcpAddHandler: vi.fn(),
  mcpRemoveHandler: vi.fn(),
  getCliVersion: vi.fn(),
  installManagedNpmUpdate: vi.fn(),
  ensureProcessManagedNpmVersionLease: vi.fn(async () => null),
  runWorkspaceRecoveryWorker: vi.fn(),
  runSessionSendMcp: vi.fn(),
  runManagedRuntimeAttestationWorker: vi.fn(),
  runManagedRuntimeBootstrap: vi.fn(),
  runManagedRuntimeBootstrapWorker: vi.fn(),
}));

vi.mock('@qwen-code/serve/managed-runtime-bootstrap.js', () => ({
  runManagedRuntimeBootstrap: mocks.runManagedRuntimeBootstrap,
}));

vi.mock('@qwen-code/serve/managed-runtime-ssh-worker.js', () => ({
  runManagedRuntimeBootstrapWorker: mocks.runManagedRuntimeBootstrapWorker,
}));

vi.mock(
  '@qwen-code/serve/support/commands/agents/session-send-mcp-server.js',
  () => ({
    runSessionSendMcp: mocks.runSessionSendMcp,
  }),
);

vi.mock('@qwen-code/serve/workspace-recovery-worker.js', () => ({
  runWorkspaceRecoveryWorker: mocks.runWorkspaceRecoveryWorker,
}));

vi.mock('@qwen-code/serve/managed-runtime-attestation-worker.js', () => ({
  runManagedRuntimeAttestationWorker: mocks.runManagedRuntimeAttestationWorker,
}));

vi.mock('./llm.js', () => ({
  main: mocks.main,
}));

vi.mock('./utils/flush-stdout.js', () => ({
  exitAfterStdout: vi.fn((code: number) => process.exit(code)),
}));

vi.mock('./utils/bundled-chunk-resolver.js', () => ({
  installBundledChunkResolver: mocks.installBundledChunkResolver,
}));

vi.mock('@qwen-code/serve/fast-path.js', () => ({
  tryRunServeFastPath: mocks.tryRunServeFastPath,
}));

vi.mock('@qwen-code/serve/support/utils/startupProfiler.js', () => ({
  initStartupProfiler: mocks.initStartupProfiler,
}));

vi.mock('./utils/acp-startup-profiler.js', () => ({
  initializeAcpStartupProfiler: mocks.initializeAcpStartupProfiler,
  markAcpStartup: mocks.markAcpStartup,
}));

vi.mock('./utils/cpuProfiler.js', () => ({
  initCpuProfiler: mocks.initCpuProfiler,
}));

vi.mock('./utils/version.js', () => ({
  getCliVersion: mocks.getCliVersion,
}));

vi.mock('./utils/managed-npm-update.js', () => ({
  installManagedNpmUpdate: mocks.installManagedNpmUpdate,
  ensureProcessManagedNpmVersionLease:
    mocks.ensureProcessManagedNpmVersionLease,
}));

vi.mock('./commands/mcp.js', () => ({
  mcpCommand: {
    command: 'mcp',
    describe: 'Manage MCP servers',
    builder: (yargs: Argv) => {
      mocks.mcpBuilder();
      return yargs
        .command({
          command: 'list',
          describe: 'List all configured MCP servers',
          handler: mocks.mcpListHandler,
        })
        .command({
          // Mirror the real add command's raw tail handling.
          command: 'add <name> <commandOrUrl>',
          describe: 'Add a server',
          builder: (subYargs: Argv) =>
            subYargs
              .parserConfiguration({
                'unknown-options-as-args': true,
                'populate--': true,
                'parse-positional-numbers': false,
              })
              .strict(false)
              .strictCommands(false)
              .middleware((argv) => {
                const args = argv._.slice(argv._.indexOf('add') + 1);
                argv['args'] = argv['--']
                  ? [...args, ...(argv['--'] as string[])]
                  : args;
              }),
          handler: mocks.mcpAddHandler,
        })
        .command({
          command: 'remove <name>',
          describe: 'Remove a server',
          handler: mocks.mcpRemoveHandler,
        })
        .demandCommand(1, 'You need at least one command before continuing.');
    },
    handler: mocks.mcpHandler,
  },
}));

vi.mock('./commands/memory.js', () => ({
  memoryCommand: {
    command: 'memory',
    describe: 'Preview and import external memories',
    builder: (yargs: Argv) =>
      yargs
        .command({
          command: 'import codex',
          describe:
            'Preview Codex memory; explicitly confirm selected sections to consolidate',
          handler: mocks.memoryImportHandler,
        })
        .demandCommand(1, 'You need at least one command before continuing.')
        .version(false),
    handler: mocks.memoryHandler,
  },
}));

describe('resolveBootstrapRoute', () => {
  it('routes top-level help, version, serve, mcp, and the Runtime worker correctly', async () => {
    expect(resolveBootstrapRoute(['--help'])).toBe('help');
    expect(resolveBootstrapRoute(['--version'])).toBe('version');
    expect(resolveBootstrapRoute(['mcp', '--version'])).toBe('version');
    expect(resolveBootstrapRoute(['serve', '--help'])).toBe('serve');
    expect(resolveBootstrapRoute(['mcp', '--help'])).toBe('mcp');
    expect(resolveBootstrapRoute(['managed-runtime-worker'])).toBe('worker');
    expect(
      resolveBootstrapRoute([
        'agents',
        'session-send-mcp',
        '--url',
        'http://127.0.0.1:4170/x/send',
      ]),
    ).toBe('worker');
    expect(
      resolveBootstrapRoute(['agents', 'join', 'https://hub/join/w']),
    ).toBe('default');
  });

  it('keeps bundled entrypoint paths out of the route detection', async () => {
    expect(resolveBootstrapRoute(['/repo/dist/cli.js', '--help'])).toBe('help');
    expect(
      resolveBootstrapRoute(['C:\\repo\\dist\\cli.js', 'mcp', '--help']),
    ).toBe('mcp');
  });

  it('falls back to the default route for normal interactive startup', async () => {
    expect(resolveBootstrapRoute([])).toBe('default');
    expect(resolveBootstrapRoute(['--model', 'gpt-4', 'Hello'])).toBe(
      'default',
    );
    expect(resolveBootstrapRoute(['--safe-mode', 'mcp', 'list'])).toBe(
      'default',
    );
  });

  it('does not treat values for global flags as positional commands or bootstrap flags', () => {
    expect(resolveBootstrapRoute(['--model', 'gpt-4', '--help'])).toBe('help');
    expect(resolveBootstrapRoute(['-p', 'hello', '--help'])).toBe('help');
    expect(resolveBootstrapRoute(['--approval-mode', 'auto', '--help'])).toBe(
      'help',
    );
    expect(resolveBootstrapRoute(['--auth-type', 'qwen-oauth', '--help'])).toBe(
      'help',
    );
    expect(
      resolveBootstrapRoute(['--append-system-prompt', 'be brief', '--help']),
    ).toBe('help');
    expect(resolveBootstrapRoute(['--worktree', '--help'])).toBe('help');
    // A version token sitting in a value flag's value slot is skipped
    // (base parity) and the argv demotes to the full parser.
    expect(resolveBootstrapRoute(['--model', '-v'])).toBe('default');
  });

  it('matches yargs value scanning for sentinels and array options', () => {
    expect(resolveBootstrapRoute(['--worktree', '--', '--help'])).toBe(
      'default',
    );
    // Array options consume at most one token (matching yargs' command-
    // detection pass), so the second value reads as a positional and demotes
    // these to the slow path, which prints the same top-level options plus
    // the full parser's command/positional sections.
    expect(
      resolveBootstrapRoute(['--extensions', 'ext1', 'ext2', '--help']),
    ).toBe('default');
    expect(
      resolveBootstrapRoute(['--include-directories', 'one', 'two', '--help']),
    ).toBe('default');
  });

  it('keeps base help routing when -- sits in a base value slot', () => {
    // The pre-PR scan skipped the token after its hardcoded value flags
    // unconditionally, even the `--` sentinel, so `qwen --model -- --help`
    // printed top-level help (exit 0) instead of booting the agent with
    // the literal prompt `--help`. Derived-only flags keep the conditional
    // skip (pinned above: the --worktree sentinel shape demotes).
    expect(resolveBootstrapRoute(['--model', '--', '--help'])).toBe('help');
    expect(resolveBootstrapRoute(['--prompt', '--', '--help'])).toBe('help');
    expect(resolveBootstrapRoute(['--resume', '--', '-h'])).toBe('help');
    expect(resolveBootstrapRoute(['--output-format', '--', '-h'])).toBe('help');
    expect(resolveBootstrapRoute(['-p', '--', '-h'])).toBe('help');
    // A real positional after the sentinel still demotes on both paths.
    expect(resolveBootstrapRoute(['--model', '--', 'foo', '--help'])).toBe(
      'default',
    );
  });

  it('does not swallow command tokens after array-option values', () => {
    // yargs detects commands in an earlier pass where these options are
    // unknown and consume at most one token; the scanner must match, or a
    // command sitting after array values misfires the top-level help path.
    expect(resolveBootstrapRoute(['--extensions=a', 'serve', '--help'])).toBe(
      'default',
    );
    expect(
      resolveBootstrapRoute(['--extensions', 'a', 'serve', '--help']),
    ).toBe('default');
    expect(resolveBootstrapRoute(['-e', 'a', 'serve', '--help'])).toBe(
      'default',
    );
    expect(
      resolveBootstrapRoute(['--include-directories', 'x', 'mcp', '--help']),
    ).toBe('default');
    expect(
      resolveBootstrapRoute(['--fallback-model', 'm1', 'serve', '--help']),
    ).toBe('default');
  });

  it('consumes hidden value options and =-form values before route detection', () => {
    // Hidden options registered outside TOP_LEVEL_HELP_OPTIONS still take
    // values the scanner must skip over.
    expect(
      resolveBootstrapRoute(['--sandbox-session-id', 'uuid', '--help']),
    ).toBe('help');
    // The `=` form carries its value inside the token and consumes nothing
    // further, so `b` reads as a positional and demotes to the slow path;
    // with --help present the full parser boots and prints help before the
    // leftover tokens matter.
    expect(resolveBootstrapRoute(['--extensions=a', 'b', 'c', '--help'])).toBe(
      'default',
    );
    // Non-array `--flag=value` keeps its value inside the token: the next
    // token must NOT be consumed (consuming it would misroute this to
    // top-level help instead of the slow-path `serve --help`).
    expect(resolveBootstrapRoute(['--model=gpt-4', 'serve', '--help'])).toBe(
      'default',
    );
  });

  it('keeps hidden boolean flags on the help fast path', () => {
    // The hidden boolean options registered inline in parse-arguments.ts are
    // part of the known-safe grammar, so they must not demote a plain help argv
    // to the slow path (base served these on the fast path).
    expect(resolveBootstrapRoute(['--experimental-acp', '--help'])).toBe(
      'help',
    );
    expect(resolveBootstrapRoute(['--experimental-skills', '--help'])).toBe(
      'help',
    );
  });

  it("skips version tokens sitting in a value flag's value slot (base parity)", () => {
    // Base's hasFlag skipped the token after every value-taking flag
    // unconditionally, so a `-v`/`--version` in the value slot was never
    // counted: `qwen -p -v -h` printed top-level help (exit 0) and
    // `qwen --model -v` demoted to the full parser. An unconditional
    // version intercept flipped every VALUE_FLAGS x {-v,--version} x
    // {-h,--help} shape from help to version; the restored skip returns
    // them to parity.
    expect(resolveBootstrapRoute(['-p', '-v', '-h'])).toBe('help');
    expect(resolveBootstrapRoute(['--model', '-v', '--help'])).toBe('help');
    expect(resolveBootstrapRoute(['--resume', '-v', '--help'])).toBe('help');
    expect(resolveBootstrapRoute(['--model', '--version', '--help'])).toBe(
      'help',
    );
    expect(resolveBootstrapRoute(['-m', '--version', '-h'])).toBe('help');
    expect(resolveBootstrapRoute(['-r', '-v', '--help'])).toBe('help');
    expect(resolveBootstrapRoute(['--output-format', '-v', '--help'])).toBe(
      'help',
    );
    expect(resolveBootstrapRoute(['--model', '-v'])).toBe('default');
    // Version tokens outside any value slot still win, with or without
    // help siblings.
    expect(resolveBootstrapRoute(['-v', '--help'])).toBe('version');
    expect(resolveBootstrapRoute(['--version', '--help'])).toBe('version');
    expect(resolveBootstrapRoute(['foo', '-v', '--help'])).toBe('version');
    expect(resolveBootstrapRoute(['serve', '-v', '--help'])).toBe('version');
    expect(resolveBootstrapRoute(['mcp', '-v', '--help'])).toBe('version');
    // Help still wins when no exact version token exists.
    expect(resolveBootstrapRoute(['--model', 'gpt-4', '--help'])).toBe('help');
    expect(resolveBootstrapRoute(['-p', 'hello', '-h'])).toBe('help');
  });

  it('intercepts version tokens in derived-only value-flag slots (base parity)', () => {
    // Base's hasFlag skipped value slots only for its hardcoded
    // 11-spelling set (BASE_VALUE_FLAGS). Flags added by the derived
    // VALUE_FLAGS (--worktree, --proxy, -e, --auth-type, --session-id,
    // --exclude-tools, --append-system-prompt, the hidden
    // --sandbox-session-id) did not consume their value slot in the base
    // scan, so a `-v`/`--version` sitting there WAS counted and base
    // printed the version. Skipping those slots here would drop the
    // intercept and corrupt real runs: `mcp add srv cmd --exclude-tools
    // -v` persisted excludeTools:["-v"], `mcp add srv cmd -e -v`
    // swallowed the `-v` env value, `--proxy -v mcp remove victim`
    // became an exit-1 Unknown argument instead of an exit-0 version
    // print, and `--worktree -v --help` printed help instead of the
    // version.
    expect(
      resolveBootstrapRoute(['--proxy', '-v', 'mcp', 'remove', 'victim']),
    ).toBe('version');
    expect(
      resolveBootstrapRoute(['mcp', 'add', 'name', 'cmd', '-e', '-v']),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        'mcp',
        'add',
        'srv',
        'cmd',
        '--exclude-tools',
        '-v',
      ]),
    ).toBe('version');
    expect(resolveBootstrapRoute(['--worktree', '-v', '--help'])).toBe(
      'version',
    );
    expect(resolveBootstrapRoute(['--exclude-tools', '-v', '--help'])).toBe(
      'version',
    );
    expect(resolveBootstrapRoute(['--auth-type', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['--session-id', '--version'])).toBe(
      'version',
    );
    expect(
      resolveBootstrapRoute(['--append-system-prompt', '-v', '--help']),
    ).toBe('version');
    expect(resolveBootstrapRoute(['--sandbox-session-id', '-v'])).toBe(
      'version',
    );
    // Base-set control: the 11 base spellings still skip their value
    // slot, unchanged by the derived-only fix above.
    expect(resolveBootstrapRoute(['--model', '-v'])).toBe('default');
    expect(resolveBootstrapRoute(['-m', '--version', '-h'])).toBe('help');
    expect(resolveBootstrapRoute(['--resume', '-v', '--help'])).toBe('help');
  });

  it('prints the version for exact version tokens with hidden help states (base parity)', () => {
    // Base printed the version even when argv carries tokens that set the
    // help flag on the full parser — probed against the base binary:
    // `help -v`, `-v help`, `foo help -v`, `--help=true -v`, `--h -v`,
    // `-dh -v`, `-help -v`, `-sh --version`, `-h=true -v`, and
    // `--help=false -v` all printed the version. Demoting these shapes to
    // the full parser is exactly what executed subcommand handlers on
    // command-prefixed argv (`mcp remove victim -v help` deleted the
    // server), so the intercept owns every exact version token instead.
    expect(resolveBootstrapRoute(['help', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['help', '--version'])).toBe('version');
    expect(resolveBootstrapRoute(['-v', 'help'])).toBe('version');
    expect(resolveBootstrapRoute(['foo', 'help', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['update', 'help', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['--help=true', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['--help=true', '--version'])).toBe('version');
    expect(resolveBootstrapRoute(['--h', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['-dh', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['-help', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['-sh', '--version'])).toBe('version');
    expect(resolveBootstrapRoute(['-h=true', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['-v', '-dh'])).toBe('version');
    expect(resolveBootstrapRoute(['--help=false', '-v'])).toBe('version');
    // Without an exact version token the help-state shapes still demote to
    // the slow path, which owns the final flag state.
    expect(resolveBootstrapRoute(['--help=true'])).toBe('default');
    expect(resolveBootstrapRoute(['--h'])).toBe('default');
    expect(resolveBootstrapRoute(['-dh'])).toBe('default');
  });

  it('routes command-prefixed version argv to the version fast path', () => {
    // Command builders disable version via `.version(false)` (mcp, hooks,
    // extensions, channel, review, auth, sessions) while the root parser's
    // version alias still consumes the token — so the full parser EXECUTES
    // the subcommand instead of printing the version (`mcp remove` deletes
    // the server and its OAuth creds). Base printed the version for these
    // argv shapes, so the bootstrap intercept restores that — including the
    // mcp add variadic tail (probed: base printed the version and persisted
    // nothing).
    expect(resolveBootstrapRoute(['mcp', '--version'])).toBe('version');
    expect(resolveBootstrapRoute(['mcp', 'list', '--version'])).toBe('version');
    expect(resolveBootstrapRoute(['mcp', '-v'])).toBe('version');
    expect(
      resolveBootstrapRoute(['mcp', 'add', 'my-server', 'node', '--version']),
    ).toBe('version');
    // Bare top-level version tokens still win; a token sitting in a value
    // flag's value slot is skipped and demotes to the full parser
    // (base parity).
    expect(resolveBootstrapRoute(['-v'])).toBe('version');
    expect(resolveBootstrapRoute(['--version'])).toBe('version');
    expect(resolveBootstrapRoute(['--model', '-v'])).toBe('default');
  });

  it('prints the version instead of persisting version-bearing mcp add argv (base parity)', () => {
    // Base printed the version and persisted NOTHING for every probed
    // version-bearing `mcp add` shape — including the variadic tail
    // (`mcp add my-server node server.js -v`), greedy-array and nargs
    // value-flag shapes, a dash token between `mcp` and `add`, and leading
    // help/version tokens. The previous add-tail exception hand-modeled the
    // builder's consumption grammar fail-open and produced corrupted
    // settings writes (`includeTools:["a","-v"]`, swallowed `-v` env
    // values); the structural close is the intercept itself.
    expect(
      resolveBootstrapRoute([
        'mcp',
        'add',
        'my-server',
        'node',
        'server.js',
        '-v',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute(['mcp', 'add', 'my-server', 'node', '--version']),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        'mcp',
        'add',
        'my-server',
        'node',
        'server.js',
        '--include-tools',
        'a',
        '-v',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        'mcp',
        'add',
        'my-server',
        'node',
        'server.js',
        '--env',
        '-v',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        'mcp',
        '--debug',
        'add',
        'my-server',
        'node',
        'server.js',
        '-v',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        '--help',
        'mcp',
        'add',
        'my-server',
        'node',
        'server.js',
        '-v',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        'mcp',
        'add',
        'my-server',
        'node',
        'server.js',
        '-v',
        'help',
      ]),
    ).toBe('version');
    // Controls: only tokens AFTER `--` are positional data the mcp fast
    // path persists verbatim.
    expect(
      resolveBootstrapRoute(['mcp', 'add', 'my-server', 'node', '--', '-v']),
    ).toBe('mcp');
    expect(resolveBootstrapRoute(['mcp', '--version'])).toBe('version');
    expect(resolveBootstrapRoute(['mcp', 'list', '--version'])).toBe('version');
  });

  it('restores base parity for command-prefixed version argv', () => {
    // Base printed the version for ANY exact `-v`/`--version` token. The
    // demotion to the full parser broke that destructively: `mcp remove x
    // -v` deleted the server (root version alias consumed the token, the
    // non-strict command tree executed), and option-shifted add argv
    // persisted corrupted entries. The intercept prints the version again,
    // unconditionally — no help-state modeling, no add-tail exception.
    expect(resolveBootstrapRoute(['mcp', 'remove', 'my-server', '-v'])).toBe(
      'version',
    );
    expect(
      resolveBootstrapRoute(['mcp', 'remove', 'my-server', '--version']),
    ).toBe('version');
    expect(
      resolveBootstrapRoute(['extensions', 'uninstall', 'foo-ext', '-v']),
    ).toBe('version');
    expect(
      resolveBootstrapRoute(['--debug', 'mcp', 'remove', 'victim', '-v']),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        '--safe-mode',
        'mcp',
        'remove',
        'victim',
        '--version',
      ]),
    ).toBe('version');
    // Option-shifted tokens before the two required add positionals are not
    // the variadic tail.
    expect(
      resolveBootstrapRoute([
        'mcp',
        'add',
        '--scope',
        'user',
        '-v',
        'name',
        'cmd',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        'mcp',
        'add',
        '--transport',
        'sse',
        '-v',
        'name',
        'cmd',
      ]),
    ).toBe('version');
    // Only one positional precedes the token: not the tail yet.
    expect(resolveBootstrapRoute(['mcp', 'add', 'name', '-v'])).toBe('version');
    // Two positionals precede: the variadic tail. Base STILL printed the
    // version and persisted nothing here (probed), so the intercept fires.
    expect(
      resolveBootstrapRoute([
        'mcp',
        'add',
        '--scope',
        'user',
        'my-server',
        'node',
        '-v',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        '--debug',
        'mcp',
        'add',
        'my-server',
        'node',
        'server.js',
        '-v',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        '--model',
        'gpt-4',
        'mcp',
        'add',
        'my-server',
        'node',
        '-v',
      ]),
    ).toBe('version');
    // serve argv is command-prefixed too.
    expect(resolveBootstrapRoute(['serve', '--version'])).toBe('version');
    // Entrance-class regressions: the old help-state guard suppressed the
    // intercept for real `--h*` options (`--host`, 14 sites) and for help
    // tokens after/around the version token, letting the full parser
    // EXECUTE the subcommand where base printed the version (probed:
    // `mcp remove victim -v help` ran the remove handler).
    expect(
      resolveBootstrapRoute([
        'review',
        'fetch-pr',
        '12345',
        'owner/repo',
        '--out',
        'report.json',
        '--host',
        'ghe.example.com',
        '-v',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute(['mcp', 'remove', 'victim', '-v', 'help']),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        'mcp',
        'remove',
        'victim',
        '--model',
        'help',
        '-v',
      ]),
    ).toBe('version');
  });

  it('demotes unrecognized short-option clusters to the slow path', () => {
    // Documented limitation (see skipOptionValues): clusters are matched as
    // whole tokens, so -h/-v inside a cluster falls back to the full boot.
    // Output stays correct via the slow path.
    expect(resolveBootstrapRoute(['-vh'])).toBe('default');
  });

  it('does not treat flags after -- as bootstrap flags', () => {
    expect(resolveBootstrapRoute(['--', '--version'])).toBe('default');
    expect(resolveBootstrapRoute(['mcp', '--', '--version'])).toBe('mcp');
  });

  it('keeps out-of-grammar argv off the help fast path; exact version tokens keep base parity', () => {
    // Structural close (not per-entrance patches): yargs' flag state is
    // last-wins and order-dependent, which exact-token scanning cannot
    // model. Each shape below was witnessed misfiring a fast path at some
    // point; all of them carry tokens outside the safe grammar (`=`-forms,
    // `--no-` negations, short clusters) and must stay off the HELP fast
    // path. Without an exact version token they demote to the slow path,
    // which owns the final flag state.
    const misfires: readonly string[][] = [
      ['--help', '--no-help'],
      ['--version=0'],
      ['--version=no'],
      ['--help', '--help=false'],
      ['-h', '-h=false'],
      ['--v=false'],
      ['--h=false'],
    ];
    for (const argv of misfires) {
      const route = resolveBootstrapRoute(argv);
      expect(route, `argv=${JSON.stringify(argv)}`).not.toBe('help');
      expect(route, `argv=${JSON.stringify(argv)}`).not.toBe('version');
    }
    // Base parity: base printed the version for ANY argv carrying an exact
    // `-v`/`--version` token, regardless of out-of-grammar siblings
    // (`--no-version`, `--version=false`, `---help`); the command-prefixed
    // intercept restores that class instead of demoting it.
    expect(resolveBootstrapRoute(['-v', '--no-version'])).toBe('version');
    expect(resolveBootstrapRoute(['--version', '--no-version'])).toBe(
      'version',
    );
    expect(resolveBootstrapRoute(['-v', '--version=false'])).toBe('version');
    expect(resolveBootstrapRoute(['---help', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['-v', '---help'])).toBe('version');
    // Controls: the plain grammar stays on the fast paths.
    expect(resolveBootstrapRoute(['--help'])).toBe('help');
    expect(resolveBootstrapRoute(['-h'])).toBe('help');
    expect(resolveBootstrapRoute(['-v'])).toBe('version');
    expect(resolveBootstrapRoute(['--version'])).toBe('version');
    expect(resolveBootstrapRoute(['--model', 'x', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['mcp', '--version'])).toBe('version');
    expect(resolveBootstrapRoute([])).toBe('default');
  });

  it('demotes unregistered flags via the KNOWN_FAST_PATH_FLAGS gate', () => {
    // The membership check is the load-bearing rule of argvSafeForFastPath:
    // KNOWN_FAST_PATH_FLAGS stores only bare registered spellings, so it
    // also rejects `--no-` negations, `=`-form resets, short-option
    // clusters, and `---` tokens. Dropping the check flips
    // `--unknown-flag --help` onto the help fast path.
    expect(resolveBootstrapRoute(['--unknown-flag', '--help'])).toBe('default');
    expect(resolveBootstrapRoute(['--unknown-flag'])).toBe('default');
    expect(resolveBootstrapRoute(['--help', '--no-help'])).toBe('default');
    expect(resolveBootstrapRoute(['--version=false', '--help'])).toBe(
      'default',
    );
    expect(resolveBootstrapRoute(['-dh', '--help'])).toBe('default');
    expect(resolveBootstrapRoute(['---help'])).toBe('default');
  });
});

describe('runCliEntry', () => {
  const savedEnv = {
    CLI_VERSION: process.env['CLI_VERSION'],
    LC_ALL: process.env['LC_ALL'],
    QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN:
      process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'],
    QWEN_CODE_MANAGED_NPM_UPDATE_VERSION:
      process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION'],
    QWEN_CODE_MESSAGING_SOCKET: process.env['QWEN_CODE_MESSAGING_SOCKET'],
    QWEN_CODE_MESSAGING_TOKEN: process.env['QWEN_CODE_MESSAGING_TOKEN'],
  };

  let stdout: string[];
  let stderr: string[];
  let savedExitCode: string | number | null | undefined;

  beforeEach(() => {
    stdout = [];
    stderr = [];
    savedExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.clearAllMocks();
    mocks.tryRunServeFastPath.mockResolvedValue(false);
    mocks.getCliVersion.mockResolvedValue('fallback-version');
    process.env['CLI_VERSION'] = '9.9.9';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    process.exitCode = savedExitCode;
    if (savedEnv.CLI_VERSION === undefined) {
      delete process.env['CLI_VERSION'];
    } else {
      process.env['CLI_VERSION'] = savedEnv.CLI_VERSION;
    }
    if (savedEnv.LC_ALL === undefined) {
      delete process.env['LC_ALL'];
    } else {
      process.env['LC_ALL'] = savedEnv.LC_ALL;
    }
    if (savedEnv.QWEN_CODE_MANAGED_NPM_UPDATE_VERSION === undefined) {
      delete process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION'];
    } else {
      process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION'] =
        savedEnv.QWEN_CODE_MANAGED_NPM_UPDATE_VERSION;
    }
    if (savedEnv.QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN === undefined) {
      delete process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'];
    } else {
      process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] =
        savedEnv.QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN;
    }
    for (const name of [
      'QWEN_CODE_MESSAGING_SOCKET',
      'QWEN_CODE_MESSAGING_TOKEN',
    ] as const) {
      if (savedEnv[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = savedEnv[name];
      }
    }
    vi.restoreAllMocks();
  });

  it('prints the version without loading the full CLI graph', async () => {
    process.env['QWEN_SERVE_PROCESS_STARTED_AT'] =
      `${process.pid}:2026-12-23T00:00:00.000Z`;
    try {
      await runCliEntry(['--version']);
      expect(process.env['QWEN_SERVE_PROCESS_STARTED_AT']).toBeUndefined();
    } finally {
      delete process.env['QWEN_SERVE_PROCESS_STARTED_AT'];
    }

    expect(stdout.join('')).toContain('9.9.9');
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.tryRunServeFastPath).not.toHaveBeenCalled();
    expect(mocks.initStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.initCpuProfiler).not.toHaveBeenCalled();
  });

  it('runs private recovery before inherited updates or normal CLI startup', async () => {
    process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION'] = '2.0.0';
    await runCliEntry(['--workspace-recovery-worker']);
    expect(mocks.runWorkspaceRecoveryWorker).toHaveBeenCalledOnce();
    expect(mocks.installManagedNpmUpdate).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.tryRunServeFastPath).not.toHaveBeenCalled();
  });

  it.each([
    { args: [], help: false, upload: false },
    { args: ['--help'], help: true, upload: false },
    { args: ['--workspace-file-upload'], help: false, upload: true },
  ])(
    'dispatches the private bootstrap entry $args before normal startup',
    async ({ args, help, upload }) => {
      process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION'] = '2.0.0';
      await runCliEntry(['managed-runtime-bootstrap', ...args]);
      expect(mocks.runManagedRuntimeBootstrap).toHaveBeenCalledWith(
        help,
        upload,
      );
      expect(mocks.installManagedNpmUpdate).not.toHaveBeenCalled();
      expect(mocks.tryRunServeFastPath).not.toHaveBeenCalled();
      expect(mocks.main).not.toHaveBeenCalled();
    },
  );

  it('serves session_send without normal startup or any stdout output', async () => {
    await runCliEntry([
      'agents',
      'session-send-mcp',
      '--url',
      'http://127.0.0.1:4170/sessions/s/runs/r/send',
    ]);

    expect(mocks.runSessionSendMcp).toHaveBeenCalledWith(
      'http://127.0.0.1:4170/sessions/s/runs/r/send',
    );
    expect(mocks.main).not.toHaveBeenCalled();
    expect(stdout.join('')).toBe('');
  });

  it('refuses session-send-mcp without a URL, on stderr only', async () => {
    await runCliEntry(['agents', 'session-send-mcp']);

    expect(process.exitCode).toBe(1);
    expect(stderr.join('')).toContain('--url');
    expect(stdout.join('')).toBe('');
    expect(mocks.runSessionSendMcp).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it.each([
    ['managed-runtime-worker', '--help'],
    ['managed-runtime-worker', '--container-boot'],
    ['managed-runtime-worker', '--port', '4096'],
    ...['0', '-1', '65536', '4.5', '1e3', ''].map((port) => [
      'managed-runtime-worker',
      '--container-boot',
      '/boot.json',
      '--port',
      port,
    ]),
    [
      'managed-runtime-worker',
      '--container-boot',
      '/boot.json',
      '--port',
      '4096',
      '--port',
      '4097',
    ],
    ['managed-runtime-worker', '--container-boot', '/boot.json', 'extra'],
    ['managed-runtime-worker', '/boot.json', '--container-boot'],
    ['managed-runtime-worker', '--standby', '--standby'],
    ['managed-runtime-worker', '--standby', '--container-boot', '/boot.json'],
    ['managed-runtime-worker', '--standby', '--port', '4096'],
    ['managed-runtime-worker', '--standby', 'extra'],
  ])('rejects invalid hidden Runtime worker arguments: %j', async (...argv) => {
    await runCliEntry(argv);

    expect(process.exitCode).toBe(1);
    expect(stderr.join('')).toContain(
      'Managed Runtime worker arguments are invalid.',
    );
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.runManagedRuntimeAttestationWorker).not.toHaveBeenCalled();
  });

  it('starts the Runtime worker in standby mode without starting the CLI', async () => {
    process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = 'guard-secret';
    mocks.runManagedRuntimeAttestationWorker.mockImplementationOnce(
      async () => {
        expect(
          process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'],
        ).toBeUndefined();
      },
    );
    await runCliEntry(['managed-runtime-worker', '--standby']);
    expect(mocks.runManagedRuntimeAttestationWorker).toHaveBeenCalledWith(
      undefined,
      undefined,
      { standby: true },
    );
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('runs the worker role it routed to when the script path is repeated', async () => {
    await runCliEntry([
      '/repo/dist/cli.js',
      '/repo/dist/cli.js',
      'managed-runtime-worker',
      '--standby',
    ]);
    expect(mocks.runManagedRuntimeAttestationWorker).toHaveBeenCalledOnce();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('passes the boot file to the container worker without starting the CLI', async () => {
    await runCliEntry([
      'managed-runtime-worker',
      '--container-boot',
      '/boot.json',
    ]);
    expect(mocks.runManagedRuntimeAttestationWorker).toHaveBeenCalledWith(
      '/boot.json',
      undefined,
      undefined,
    );
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it.each([
    ['--container-boot', '/boot.json', '--port', '4096'],
    ['--port=4096', '--container-boot', '/boot.json'],
  ])(
    'passes an explicit control port to the container worker',
    async (...args) => {
      await runCliEntry(['managed-runtime-worker', ...args]);
      expect(mocks.runManagedRuntimeAttestationWorker).toHaveBeenCalledWith(
        '/boot.json',
        4096,
        undefined,
      );
      expect(mocks.main).not.toHaveBeenCalled();
    },
  );

  it('runs a managed update worker without starting the CLI', async () => {
    process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION'] = '2.0.0';
    process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = 'guard-secret';
    process.env['QWEN_SERVE_PROCESS_STARTED_AT'] =
      `${process.pid}:2026-12-23T00:00:00.000Z`;
    mocks.installManagedNpmUpdate.mockImplementationOnce(async () => {
      expect(
        process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'],
      ).toBeUndefined();
      expect(process.env['QWEN_SERVE_PROCESS_STARTED_AT']).toBeUndefined();
    });

    try {
      await runCliEntry([]);
      expect(process.env['QWEN_SERVE_PROCESS_STARTED_AT']).toBeUndefined();
    } finally {
      delete process.env['QWEN_SERVE_PROCESS_STARTED_AT'];
    }

    expect(mocks.installManagedNpmUpdate).toHaveBeenCalledWith('2.0.0');
    expect(process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION']).toBeUndefined();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('scrubs an inherited messaging pair before the managed update spawns npm', async () => {
    // The pair names an ancestor session's inbox and authenticates to it.
    // installManagedNpmUpdate spawns npm with the full environment, so a
    // pair surviving to here reaches the installed package's lifecycle
    // scripts — third-party code able to inject into the live session.
    // This route never reaches main(), so the entry-level scrub is the
    // only thing standing between them.
    process.env['QWEN_CODE_MESSAGING_SOCKET'] = '/tmp/ancestor.sock';
    process.env['QWEN_CODE_MESSAGING_TOKEN'] = 'ancestor-token';
    process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION'] = '2.0.0';
    mocks.installManagedNpmUpdate.mockImplementationOnce(async () => {
      expect(process.env['QWEN_CODE_MESSAGING_SOCKET']).toBeUndefined();
      expect(process.env['QWEN_CODE_MESSAGING_TOKEN']).toBeUndefined();
    });

    await runCliEntry([]);

    expect(mocks.installManagedNpmUpdate).toHaveBeenCalledWith('2.0.0');
  });

  it('scrubs an inherited messaging pair on the fast paths that never reach main', async () => {
    // serve and mcp dispatch without main(), and both hand the full
    // environment to the children they start.
    for (const argv of [['mcp'], ['serve']]) {
      process.env['QWEN_CODE_MESSAGING_SOCKET'] = '/tmp/ancestor.sock';
      process.env['QWEN_CODE_MESSAGING_TOKEN'] = 'ancestor-token';

      await runCliEntry(argv);

      expect(process.env['QWEN_CODE_MESSAGING_SOCKET']).toBeUndefined();
      expect(process.env['QWEN_CODE_MESSAGING_TOKEN']).toBeUndefined();
    }
  });

  it('falls back to getCliVersion when CLI_VERSION is unset', async () => {
    delete process.env['CLI_VERSION'];

    await runCliEntry(['--version']);

    expect(stdout.join('')).toContain('fallback-version');
    expect(mocks.getCliVersion).toHaveBeenCalledTimes(1);
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.tryRunServeFastPath).not.toHaveBeenCalled();
  });

  it('prints top-level help without loading the full CLI graph', async () => {
    await runCliEntry(['--help']);

    const helpText = stdout.join('');
    expect(helpText).toContain('Usage: qwen [options] [command]');
    expect(helpText).toContain('\nCommands:');
    expect(helpText).toContain('\nOptions:');
    // The default command and its positional are part of the contract this
    // help output is supposed to state: `--prompt`'s own deprecation notice
    // points users at the positional prompt form, so it has to be listed.
    expect(helpText).toContain('\nPositionals:');
    expect(helpText).toContain('qwen [query..]');
    expect(helpText).toContain('Launch Qwen Code CLI');
    expect(helpText).toContain('[default]');
    expect(helpText).toContain('Positional prompt.');
    expect(helpText).toContain('hooks <command>');
    expect(helpText).toContain(
      'List, diagnose, disable, enable and remove hooks.',
    );
    expect(helpText).toContain('Manage MCP servers');
    expect(helpText).toContain('Run Qwen Code as a local HTTP daemon');
    expect(helpText).toContain('--model');
    expect(helpText).toContain('-p, --prompt');
    expect(helpText).toContain('--safe-mode');
    expect(helpText).toContain('-s, --sandbox');
    expect(helpText).toContain('-o, --output-format');
    expect(helpText).toContain('-r, --resume');
    for (const [name] of TOP_LEVEL_HELP_OPTIONS) {
      expect(helpText).toContain(`--${name}`);
    }
    expect(helpText).toContain(
      '"openai", "openai-responses", "anthropic", "qwen-oauth", "qwen-subscription", "gemini", "vertex-ai"',
    );
    // The fast path mirrors parse-arguments.ts and wraps help at the terminal
    // width; in a non-TTY (columns unset) that disables wrapping, so a
    // description longer than yargs' 80-column fallback renders on one unbroken
    // line.
    expect(helpText).toContain(
      'Maximum cumulative tool calls executed during the run (success or ' +
        'failure; `structured_output` under --json-schema is exempt).',
    );
    expect(helpText).toContain('deprecated');
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.tryRunServeFastPath).not.toHaveBeenCalled();
    expect(mocks.initStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.initCpuProfiler).not.toHaveBeenCalled();
  });

  it('prints fast-path help in English under a German locale', async () => {
    // Without the `.locale('en')` pin yargs detects LC_ALL and renders its
    // bundled German boilerplate, reopening the fast/slow output divergence.
    process.env['LC_ALL'] = 'de_DE.UTF-8';

    await runCliEntry(['--help']);

    const helpText = stdout.join('');
    expect(helpText).toContain('\nCommands:');
    expect(helpText).not.toContain('Kommandos:');
  });

  it('routes the MCP help path without booting gemini', async () => {
    await runCliEntry(['mcp', '--help']);

    expect(stdout.join('')).toContain('Manage MCP servers');
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.tryRunServeFastPath).not.toHaveBeenCalled();
    expect(mocks.initStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.initCpuProfiler).not.toHaveBeenCalled();
    expect(mocks.mcpBuilder).not.toHaveBeenCalled();
  });

  it('does not execute MCP subcommands when showing subcommand help', async () => {
    await runCliEntry(['mcp', 'list', '--help']);

    const helpText = stdout.join('');
    expect(helpText).toContain('List all configured MCP servers');
    expect(mocks.mcpListHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.initStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.initCpuProfiler).not.toHaveBeenCalled();
  });

  it('executes MCP subcommands through the fast path', async () => {
    await runCliEntry(['mcp', 'list']);

    expect(mocks.mcpListHandler).toHaveBeenCalledTimes(1);
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.initStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.initCpuProfiler).not.toHaveBeenCalled();
  });

  it('executes MCP subcommands after -- through the fast path', async () => {
    await runCliEntry(['mcp', '--', 'list']);

    expect(mocks.mcpListHandler).toHaveBeenCalledTimes(1);
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.initStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.initCpuProfiler).not.toHaveBeenCalled();
  });

  registerMcpPrefixTests(mocks, () => ({ stdout, stderr }));

  it('uses the full CLI when global flags precede MCP commands', async () => {
    await runCliEntry(['--safe-mode', 'mcp', 'list']);

    expect(mocks.main).toHaveBeenCalledTimes(1);
    expect(mocks.mcpListHandler).not.toHaveBeenCalled();
  });

  it('lets the entrypoint report a fatal MCP configuration failure once', async () => {
    const error = new FatalError('Repair operator settings and restart.', 52);
    mocks.mcpListHandler.mockRejectedValueOnce(error);
    const stdout = vi.spyOn(process.stdout, 'write');
    const stderr = vi.spyOn(process.stderr, 'write');
    await expect(runCliEntry(['mcp', 'list'])).rejects.toBe(error);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  });

  it('fails MCP fast-path validation without loading the full CLI', async () => {
    await runCliEntry(['mcp', 'doesnotexist']);

    expect(process.exitCode).toBe(1);
    expect(stderr.join('')).toContain('Unknown command: doesnotexist');
    expect(mocks.mcpListHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.initStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.initCpuProfiler).not.toHaveBeenCalled();
  });

  it('does not run MCP subcommands with unknown options', async () => {
    await runCliEntry(['mcp', 'list', '--unknown']);

    expect(process.exitCode).toBe(1);
    expect(stderr.join('')).toContain('Unknown argument: unknown');
    expect(mocks.mcpListHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('reports routine MCP argument errors without loading the full CLI', async () => {
    await runCliEntry(['mcp', 'add']);

    expect(process.exitCode).toBe(1);
    expect(stderr.join('')).toContain('Not enough non-option arguments');
    expect(mocks.mcpAddHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('prints memory help to stdout and exits 0 when no subcommand is given', async () => {
    await runCliEntry(['memory']);

    expect(stdout.join('')).toContain('Usage: qwen memory <command>');
    expect(stdout.join('')).toContain('qwen memory import codex');
    expect(stderr.join('')).toBe('');
    expect(process.exitCode).toBeUndefined();
    expect(mocks.memoryHandler).not.toHaveBeenCalled();
    expect(mocks.memoryImportHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('prints memory help for the -h alias without loading the full CLI', async () => {
    await runCliEntry(['memory', '-h']);

    expect(stdout.join('')).toContain('Usage: qwen memory <command>');
    expect(stderr.join('')).toBe('');
    expect(process.exitCode).toBeUndefined();
    expect(mocks.memoryHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('executes memory subcommands through the fast path', async () => {
    await runCliEntry(['memory', 'import', 'codex']);

    expect(mocks.memoryImportHandler).toHaveBeenCalledTimes(1);
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.initStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.initCpuProfiler).not.toHaveBeenCalled();
  });

  it('does not treat an option-shifted memory argv as a bare help request', async () => {
    await runCliEntry(['memory', '--json', 'import', 'codex']);

    expect(process.exitCode).toBe(1);
    expect(stdout.join('')).not.toContain('Usage: qwen memory <command>');
    expect(stderr.join('')).toContain('Unknown command: codex');
    expect(mocks.memoryImportHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('prints the version instead of executing mcp remove on version argv', async () => {
    await runCliEntry(['mcp', 'remove', 'victim', '-v']);

    expect(stdout.join('')).toContain('9.9.9');
    expect(mocks.mcpRemoveHandler).not.toHaveBeenCalled();
    expect(mocks.mcpAddHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('prints the version for flag-prefixed mcp remove version argv', async () => {
    await runCliEntry(['--debug', 'mcp', 'remove', 'victim', '-v']);

    expect(stdout.join('')).toContain('9.9.9');
    expect(mocks.mcpRemoveHandler).not.toHaveBeenCalled();
    expect(mocks.mcpAddHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('prints the version instead of persisting an option-shifted mcp add', async () => {
    await runCliEntry(['mcp', 'add', '--scope', 'user', '-v', 'name', 'cmd']);

    expect(stdout.join('')).toContain('9.9.9');
    expect(mocks.mcpAddHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('prints the version instead of persisting flag-prefixed mcp add version argv', async () => {
    // Base printed the version and persisted nothing for this shape
    // (probed against the base binary with a sandboxed settings file).
    await runCliEntry([
      '--debug',
      'mcp',
      'add',
      'my-server',
      'node',
      'server.js',
      '-v',
    ]);

    expect(stdout.join('')).toContain('9.9.9');
    expect(mocks.mcpAddHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('keeps the serve fast path ahead of the full CLI startup', async () => {
    mocks.tryRunServeFastPath.mockResolvedValue(true);

    await runCliEntry(['serve']);

    expect(mocks.tryRunServeFastPath).toHaveBeenCalledWith(['serve']);
    expect(mocks.main).not.toHaveBeenCalled();
  });

  // module.enableCompileCache only exists from Node 22.1.0 while the declared
  // engine floor is >=22.0.0, so spying on it unconditionally would red a
  // supported runtime.
  it.skipIf(!nodeModule.enableCompileCache)(
    'enables the compile cache once for serve and default launches and publishes it for children',
    async () => {
      const savedCache = process.env['NODE_COMPILE_CACHE'];
      const savedPending = process.env['QWEN_CODE_PENDING_COMPILE_CACHE'];
      const restore = (name: string, value: string | undefined) => {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      };
      delete process.env['NODE_COMPILE_CACHE'];
      delete process.env['QWEN_CODE_PENDING_COMPILE_CACHE'];
      const enabledResult = {
        status: nodeModule.constants.compileCacheStatus.ENABLED,
        message: 'enabled',
        directory: '/tmp/test-compile-cache',
      };
      const enableSpy = vi
        .spyOn(nodeModule, 'enableCompileCache')
        .mockReturnValue(enabledResult);

      try {
        mocks.tryRunServeFastPath.mockImplementationOnce(async () => {
          expect(enableSpy).toHaveBeenCalledTimes(1);
          return true;
        });

        await runCliEntry(['serve']);

        expect(enableSpy).toHaveBeenCalledTimes(1);
        expect(mocks.main).not.toHaveBeenCalled();
        expect(process.env['QWEN_CODE_PENDING_COMPILE_CACHE']).toBe(
          '/tmp/test-compile-cache',
        );

        enableSpy.mockClear();
        delete process.env['QWEN_CODE_PENDING_COMPILE_CACHE'];
        mocks.tryRunServeFastPath.mockImplementationOnce(async () => {
          expect(enableSpy).toHaveBeenCalledTimes(1);
          return false;
        });
        mocks.main.mockImplementationOnce(async () => {
          expect(enableSpy).toHaveBeenCalledTimes(1);
        });

        await runCliEntry(['serve', '--help-like-fallback']);

        expect(enableSpy).toHaveBeenCalledTimes(1);
        expect(mocks.main).toHaveBeenCalledTimes(1);

        // A bare `qwen` launch takes the 'default' route and must be cached too.
        enableSpy.mockClear();
        delete process.env['QWEN_CODE_PENDING_COMPILE_CACHE'];
        mocks.main.mockImplementationOnce(async () => {
          expect(enableSpy).toHaveBeenCalledTimes(1);
        });

        await runCliEntry([]);

        expect(enableSpy).toHaveBeenCalledTimes(1);
        expect(process.env['QWEN_CODE_PENDING_COMPILE_CACHE']).toBe(
          '/tmp/test-compile-cache',
        );

        const checkWorkerCached = async (args: string[]) => {
          enableSpy.mockClear();
          process.env['NODE_COMPILE_CACHE'] = '/tmp/inherited-cache';
          delete process.env['QWEN_CODE_PENDING_COMPILE_CACHE'];
          const worker =
            args[0] === 'managed-runtime-worker'
              ? mocks.runManagedRuntimeAttestationWorker
              : mocks.runManagedRuntimeBootstrapWorker;
          worker.mockImplementationOnce(() => {
            expect(enableSpy).toHaveBeenCalledTimes(1);
          });
          await runCliEntry(args);
          expect(enableSpy).toHaveBeenCalledTimes(1);
          expect(process.env['NODE_COMPILE_CACHE']).toBeUndefined();
          expect(
            process.env['QWEN_CODE_PENDING_COMPILE_CACHE'],
          ).toBeUndefined();
        };
        await checkWorkerCached(['managed-runtime-worker']);
        await checkWorkerCached([
          'managed-runtime-bootstrap-worker',
          '/tmp/runtime',
        ]);
        expect(mocks.runManagedRuntimeBootstrapWorker).toHaveBeenCalledWith(
          '/tmp/runtime',
        );

        // An explicit cache directory always wins over the generated one.
        enableSpy.mockClear();
        process.env['NODE_COMPILE_CACHE'] = '/tmp/explicit-cache';
        delete process.env['QWEN_CODE_PENDING_COMPILE_CACHE'];
        mocks.tryRunServeFastPath.mockResolvedValueOnce(true);

        await runCliEntry(['serve']);

        expect(process.env['QWEN_CODE_PENDING_COMPILE_CACHE']).toBeUndefined();

        // A cache Node refused to enable must not be handed to children.
        delete process.env['NODE_COMPILE_CACHE'];
        enableSpy.mockReturnValue({
          ...enabledResult,
          status: nodeModule.constants.compileCacheStatus.FAILED,
        });
        mocks.tryRunServeFastPath.mockResolvedValueOnce(true);

        await runCliEntry(['serve']);

        expect(process.env['QWEN_CODE_PENDING_COMPILE_CACHE']).toBeUndefined();

        enableSpy.mockClear();
        await runCliEntry(['--version']);
        await runCliEntry(['--help']);
        expect(enableSpy).not.toHaveBeenCalled();
      } finally {
        restore('NODE_COMPILE_CACHE', savedCache);
        restore('QWEN_CODE_PENDING_COMPILE_CACHE', savedPending);
      }
    },
  );

  it('installs the chunk resolver once before the serve fast path runs', async () => {
    mocks.tryRunServeFastPath.mockImplementationOnce(async () => {
      expect(mocks.installBundledChunkResolver).toHaveBeenCalledTimes(1);
      return true;
    });

    await runCliEntry(['serve']);

    expect(mocks.installBundledChunkResolver).toHaveBeenCalledTimes(1);
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('does not install the chunk resolver twice when serve with ACP falls through', async () => {
    await runCliEntry(['serve', '--acp']);

    expect(mocks.tryRunServeFastPath).toHaveBeenCalledTimes(1);
    expect(mocks.installBundledChunkResolver).toHaveBeenCalledTimes(1);
    expect(mocks.main).toHaveBeenCalledTimes(1);
  });

  it.each(['--acp', '--experimental-acp'])(
    'installs the chunk resolver once before the full %s startup',
    async (flag) => {
      mocks.main.mockImplementationOnce(async () => {
        expect(mocks.installBundledChunkResolver).toHaveBeenCalledTimes(1);
      });

      await runCliEntry([flag]);

      expect(mocks.installBundledChunkResolver).toHaveBeenCalledTimes(1);
      expect(mocks.main).toHaveBeenCalledTimes(1);
    },
  );

  it.each([[], ['--acp=false']])(
    'installs the chunk resolver once before default full CLI startup for %j',
    async (...argv) => {
      mocks.main.mockImplementationOnce(async () => {
        expect(mocks.installBundledChunkResolver).toHaveBeenCalledTimes(1);
      });

      await runCliEntry(argv);

      expect(mocks.installBundledChunkResolver).toHaveBeenCalledTimes(1);
      expect(mocks.main).toHaveBeenCalledTimes(1);
    },
  );

  it.each([['--help'], ['--version']])(
    'does not install the chunk resolver for lightweight fast path %j',
    async (...argv) => {
      await runCliEntry(argv);

      expect(mocks.installBundledChunkResolver).not.toHaveBeenCalled();
    },
  );

  it('initializes profilers once when the serve fast path falls back', async () => {
    mocks.tryRunServeFastPath.mockResolvedValue(false);

    await runCliEntry(['serve']);

    expect(mocks.tryRunServeFastPath).toHaveBeenCalledWith(['serve']);
    expect(mocks.main).toHaveBeenCalledTimes(1);
  });

  it('preserves the external Guard token for the full serve parser', async () => {
    process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = 'guard-secret';
    mocks.tryRunServeFastPath.mockResolvedValue(false);
    mocks.main.mockImplementationOnce(async () => {
      expect(process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN']).toBe(
        'guard-secret',
      );
    });

    await runCliEntry(['serve']);

    expect(mocks.main).toHaveBeenCalledTimes(1);
  });

  it('scrubs the external Guard token before non-serve startup', async () => {
    process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = 'guard-secret';
    mocks.main.mockImplementationOnce(async () => {
      expect(
        process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'],
      ).toBeUndefined();
    });

    await runCliEntry([]);

    expect(mocks.main).toHaveBeenCalledTimes(1);
  });

  it('loads gemini on the default path', async () => {
    await runCliEntry([]);

    expect(mocks.main).toHaveBeenCalledTimes(1);
    expect(mocks.initializeAcpStartupProfiler).not.toHaveBeenCalled();
  });

  it('profiles the Gemini module import only on the ACP path', async () => {
    await runCliEntry(['--acp']);

    expect(mocks.initializeAcpStartupProfiler).toHaveBeenCalledTimes(1);
    expect(mocks.markAcpStartup.mock.calls).toEqual([
      ['geminiImportStart'],
      ['geminiImportEnd'],
    ]);
    expect(mocks.main).toHaveBeenCalledTimes(1);
  });

  it('does not profile when ACP is explicitly disabled', async () => {
    await runCliEntry(['--acp=false']);

    expect(mocks.initializeAcpStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.markAcpStartup).not.toHaveBeenCalled();
    expect(mocks.main).toHaveBeenCalledTimes(1);
  });
});

describe('stampCliEntryEnv', () => {
  // Isolated because the CLI exports QWEN_CODE_CLI to every shell it spawns —
  // a test run started from inside a qwen session inherits it.
  let originalCli: string | undefined;
  let tempDir: string;

  beforeEach(() => {
    originalCli = process.env['QWEN_CODE_CLI'];
    delete process.env['QWEN_CODE_CLI'];
    tempDir = mkdtempSync(path.join(tmpdir(), 'qwen-entry-stamp-'));
  });

  afterEach(() => {
    if (originalCli !== undefined) {
      process.env['QWEN_CODE_CLI'] = originalCli;
    } else {
      delete process.env['QWEN_CODE_CLI'];
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('stamps the built bin entry so skill shell-outs reach THIS build', () => {
    // A direct workspace launch (`node dist/index.js`) never passes through
    // scripts/cli-entry.js, so without this stamp every
    // `"${QWEN_CODE_CLI:-qwen}"` resolved a global install off PATH.
    const entry = path.join(tempDir, 'index.js');
    writeFileSync(entry, '#!/usr/bin/env node\nconsole.log("hi");\n');

    stampCliEntryEnv(entry);

    expect(process.env['QWEN_CODE_CLI']).toBe(entry);
  });

  it("never overwrites an outer launcher's stamp", () => {
    // cli-entry.js may have selected a standalone shim, and the desktop app
    // stamps its vendored bundle — both know launch details this module
    // cannot see, and both run before runCliEntryPoint in the same process.
    const entry = path.join(tempDir, 'index.js');
    writeFileSync(entry, '#!/usr/bin/env node\n');
    process.env['QWEN_CODE_CLI'] = '/outer/launcher/qwen';

    stampCliEntryEnv(entry);

    expect(process.env['QWEN_CODE_CLI']).toBe('/outer/launcher/qwen');
  });

  it('treats an inherited empty string as unset', () => {
    // A parent session's spawn filter writes '' for an entry its shell could
    // not exec. That verdict is about the parent's entry — this build must
    // still stamp its own.
    const entry = path.join(tempDir, 'index.js');
    writeFileSync(entry, '#!/usr/bin/env node\n');
    process.env['QWEN_CODE_CLI'] = '';

    stampCliEntryEnv(entry);

    expect(process.env['QWEN_CODE_CLI']).toBe(entry);
  });

  it.skipIf(process.platform === 'win32')(
    'grants the execute bit tsc never emits, so the spawn filter passes the stamp',
    () => {
      // tsc writes dist/index.js as 0644 and only npm's bin-link chmods it; the
      // spawn-time filter in core blanks a shebang-bearing entry without X_OK,
      // which would turn this stamp into a no-op on every plain-build checkout.
      const entry = path.join(tempDir, 'index.js');
      writeFileSync(entry, '#!/usr/bin/env node\n', { mode: 0o644 });

      stampCliEntryEnv(entry);

      expect(process.env['QWEN_CODE_CLI']).toBe(entry);
      expect(statSync(entry).mode & 0o111).not.toBe(0);
    },
  );

  it('leaves the slot unset when the derived entry does not exist', () => {
    stampCliEntryEnv(path.join(tempDir, 'no', 'such', 'index.js'));

    expect(process.env['QWEN_CODE_CLI']).toBeUndefined();
  });

  it('derives the bin entry one level up from the compiled module', () => {
    // cli.ts emits to dist/src/cli.js and the shebang bin is dist/index.js —
    // one level up, not two. Two lands on the unbuilt packages/cli/index.js,
    // which fails the existence check and silently never stamps, and no other
    // test can catch that: the derivation is only reachable under a built
    // layout, where vitest never runs.
    const source = readFileSync('src/cli.ts', 'utf8');
    expect(source).toContain("new URL('../index.js', import.meta.url)");
    expect(
      new URL('../index.js', 'file:///repo/packages/cli/dist/src/cli.js')
        .pathname,
    ).toBe('/repo/packages/cli/dist/index.js');
  });

  it('default derivation never throws and never stamps outside a built layout', () => {
    // Under vitest Vite rewrites new URL(…, import.meta.url) to a non-file
    // URL, and in dev runs the derived ../index.js is the unbuilt
    // packages/cli/index.js. Both must keep the bare-`qwen` fallback — a
    // failed derivation taking the CLI down would be worse than the version
    // skew this stamp exists to fix.
    stampCliEntryEnv();

    expect(process.env['QWEN_CODE_CLI']).toBeUndefined();
  });
});

describe('bootstrap import boundaries', () => {
  it('installs the chunk resolver before importing the serve fast path', () => {
    // Runtime mocks observe the call, not module evaluation; pin the import
    // boundary too so moving installation after the import cannot pass.
    const source = readFileSync('src/cli.ts', 'utf8');
    const install = source.indexOf(
      'installBundledChunkResolver(import.meta.url)',
    );
    const fastPathImport = source.indexOf("'@qwen-code/serve/fast-path.js'");

    expect(install).toBeGreaterThan(-1);
    expect(fastPathImport).toBeGreaterThan(install);
  });

  it('does not statically import the full gemini entry before the serve fast path can run', () => {
    const cliSource = readFileSync('src/cli.ts', 'utf8');

    expect(cliSource).not.toContain("import './llm.js'");
    expect(cliSource).not.toContain("import { main } from './llm.js'");
    expect(cliSource).not.toContain("process.argv[2] === 'serve'");
    expect(cliSource).toContain("'@qwen-code/serve/fast-path.js'");
  });

  it('keeps fast-path-only dependencies out of static imports', () => {
    const source = readFileSync('src/cli.ts', 'utf8');

    expect(source).not.toContain("import yargs from 'yargs'");
    expect(source).not.toContain("from '@qwen-code/qwen-code-core'");
    expect(source).not.toContain("import './llm.js'");
    expect(source).not.toContain("import { main } from './llm.js'");
    expect(source).not.toContain("from './utils/acp-startup-profiler.js'");
  });

  it('keeps the shared option definitions off the core package barrel', () => {
    // cli.ts evaluates top-level-options.js in-process on every fast path,
    // so only erased `import type` statements and pure leaf core subpaths
    // are allowed here. The full static bundle closure is also guarded
    // structurally by checkEntryBootstrapBoundary in
    // scripts/check-serve-fast-path-bundle.js.
    const source = readFileSync('src/config/top-level-options.ts', 'utf8');
    for (const statement of source.match(/^import[\s\S]*?;/gm) ?? []) {
      if (statement.startsWith('import type ')) continue;
      expect(statement).toMatch(
        /from '@qwen-code\/qwen-code-core\/(config\/approval-mode|utils\/auth-type)\.js';$/,
      );
    }
  });

  it('initializes profilers during bootstrap module evaluation', () => {
    const source = readFileSync('src/cli.ts', 'utf8');

    expect(source).toContain(
      "import { initStartupProfiler } from './utils/startupProfiler.js'",
    );
    expect(source).toContain(
      "import { initCpuProfiler } from './utils/cpuProfiler.js'",
    );
    expect(source.indexOf('initStartupProfiler();')).toBeLessThan(
      source.indexOf('export async function runCliEntry('),
    );
    expect(source.indexOf('initCpuProfiler();')).toBeLessThan(
      source.indexOf('export async function runCliEntry('),
    );
  });

  it('uses the bootstrap file as the production bundle entry', () => {
    const source = readFileSync('../../esbuild.config.js', 'utf8');

    expect(source).toContain("cli: 'packages/cli/src/cli.ts'");
    expect(source).toContain(
      "'execution-worker': 'packages/core/src/services/execution-worker-main.ts'",
    );
  });

  it('keeps bootstrap fast paths in-process in the npm bin wrapper', () => {
    const source = readFileSync('../../scripts/cli-entry.js', 'utf8');

    expect(source).toContain('function isInProcessFastPath()');
    expect(source).toContain("first === 'serve'");
    expect(source).toContain("first === 'mcp'");
    expect(source).toContain("first === 'memory'");
    expect(source).toContain("hasFlag('--help', '-h')");
    expect(source).toContain("hasFlag('--version', '-v')");
    expect(source).toContain(
      `UPDATE_COMPLETE_EXIT_CODE = ${UPDATE_COMPLETE_EXIT_CODE}`,
    );
  });

  it('publishes the daemon compile cache without overriding user policy', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'qwen-compile-cache-'));
    const entryPath = path.join(tempDir, 'cli-entry.mjs');
    const unsupportedEntryPath = path.join(
      tempDir,
      'unsupported-cli-entry.mjs',
    );
    const probeEntryPath = path.join(tempDir, 'compile-cache-probe.mjs');
    try {
      copyFileSync('../../scripts/cli-entry.js', entryPath);
      writeFileSync(
        unsupportedEntryPath,
        readFileSync('../../scripts/cli-entry.js', 'utf8').replace(
          "const { default: module } = await import('node:module');",
          'const module = {};',
        ),
      );
      writeFileSync(
        probeEntryPath,
        [
          "import module from 'node:module';",
          'const result = module.enableCompileCache?.();',
          'process.stdout.write(JSON.stringify(Boolean(',
          '  result?.status === module.constants?.compileCacheStatus?.ENABLED &&',
          '    result?.directory,',
          ')));',
        ].join('\n'),
      );
      writeFileSync(
        path.join(tempDir, 'cli.js'),
        [
          'process.stdout.write(JSON.stringify({',
          '  cacheDir: process.env.NODE_COMPILE_CACHE,',
          '  pendingCacheDir: process.env.QWEN_CODE_PENDING_COMPILE_CACHE,',
          '}));',
        ].join('\n'),
      );
      const baseEnv = { ...process.env };
      delete baseEnv['NODE_COMPILE_CACHE'];
      delete baseEnv['NODE_DISABLE_COMPILE_CACHE'];
      const runEntry = (
        env: NodeJS.ProcessEnv,
        args: string[] = ['serve'],
        selectedEntryPath = entryPath,
      ) =>
        JSON.parse(
          execFileSync(process.execPath, [selectedEntryPath, ...args], {
            encoding: 'utf8',
            env,
          }),
        );

      const canEnableCompileCache = JSON.parse(
        execFileSync(process.execPath, [probeEntryPath], {
          encoding: 'utf8',
          env: baseEnv,
        }),
      );
      if (canEnableCompileCache) {
        expect(runEntry(baseEnv)).toEqual({
          pendingCacheDir: expect.any(String),
        });
      } else {
        expect(runEntry(baseEnv)).toEqual({});
      }
      expect(runEntry(baseEnv, ['serve'], unsupportedEntryPath)).toEqual({});
      expect(runEntry(baseEnv, ['mcp', 'list'])).toEqual({});

      const configuredCacheDir = path.join(tempDir, 'configured-cache');
      expect(
        runEntry({
          ...baseEnv,
          NODE_COMPILE_CACHE: configuredCacheDir,
        }),
      ).toEqual({ cacheDir: configuredCacheDir });

      expect(
        runEntry({
          ...baseEnv,
          NODE_DISABLE_COMPILE_CACHE: '1',
        }),
      ).toEqual({});
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'reloads the CLI through a stable shim after an update',
    () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), 'qwen-cli-update-'));
      const wrongDir = mkdtempSync(path.join(tmpdir(), 'qwen-cli-wrong-'));
      const oldDir = path.join(tempDir, 'old');
      const newDir = path.join(tempDir, 'new');
      const binPath = path.join(tempDir, 'qwen');
      try {
        mkdirSync(oldDir);
        mkdirSync(newDir);
        copyFileSync(
          '../../scripts/cli-entry.js',
          path.join(oldDir, 'entry.mjs'),
        );
        copyFileSync(
          '../../scripts/cli-entry.js',
          path.join(newDir, 'entry.mjs'),
        );
        writeFileSync(
          path.join(oldDir, 'cli.js'),
          `import { chmodSync, rmSync, writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(binPath)}, ${JSON.stringify(`#!/bin/sh\nexec "${process.execPath}" "${path.join(newDir, 'entry.mjs')}" "$@"\n`)});\nchmodSync(${JSON.stringify(binPath)}, 0o755);\nrmSync(${JSON.stringify(oldDir)}, { recursive: true, force: true });\nprocess.exit(${UPDATE_COMPLETE_EXIT_CODE});\n`,
        );
        writeFileSync(
          path.join(newDir, 'cli.js'),
          "process.stdout.write(`${JSON.stringify({ args: process.argv.slice(2), skip: process.env.QWEN_CODE_SKIP_UPDATE_CHECK_ONCE, hasLauncherPid: /^\\d+$/.test(process.env.QWEN_CODE_LAUNCHER_PID ?? ''), launcherPath: process.env.QWEN_CODE_LAUNCHER_PATH })}\\n`);\n",
        );
        writeFileSync(
          binPath,
          `#!/bin/sh\nexec "${process.execPath}" "${path.join(oldDir, 'entry.mjs')}" "$@"\n`,
        );
        chmodSync(binPath, 0o755);
        writeFileSync(
          path.join(wrongDir, 'qwen'),
          '#!/bin/sh\necho wrong-launcher\n',
        );
        chmodSync(path.join(wrongDir, 'qwen'), 0o755);

        const output = execFileSync(binPath, ['--prompt', 'a&b'], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${wrongDir}${path.delimiter}${tempDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
          },
        });

        expect(JSON.parse(output)).toEqual({
          args: ['--prompt', 'a&b'],
          skip: 'true',
          // Outside Windows the CLI runs inside the launcher process, so
          // there is no separate launcher pid to wait for.
          hasLauncherPid: false,
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
        rmSync(wrongDir, { recursive: true, force: true });
      }
    },
  );

  it('preserves FatalSandboxError exit code 44 without treating it as an update relaunch', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'qwen-cli-sandbox-exit-'));
    const entryPath = path.join(tempDir, 'cli-entry.mjs');
    try {
      copyFileSync('../../scripts/cli-entry.js', entryPath);
      writeFileSync(
        path.join(tempDir, 'cli.js'),
        "process.stderr.write('Invalid sandbox command\\n');\nprocess.exit(44);\n",
      );
      const childEnv = { ...process.env };
      delete childEnv['QWEN_CODE_LAUNCHER_PATH'];
      const result = spawnSync(
        process.execPath,
        [entryPath, '--sandbox', 'bogus', '-p', 'hi'],
        { encoding: 'utf8', env: childEnv },
      );
      expect(result.status).toBe(44);
      expect(result.stderr).toContain('Invalid sandbox command');
      expect(result.stderr).not.toContain('Update successful!');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('does not pass the standalone launcher hint to child processes', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'qwen-cli-launcher-env-'));
    const entryPath = path.join(tempDir, 'entry.mjs');
    const launcherPath = path.join(tempDir, 'qwen');
    try {
      copyFileSync('../../scripts/cli-entry.js', entryPath);
      writeFileSync(
        path.join(tempDir, 'cli.js'),
        'process.stdout.write(JSON.stringify({ launcherPath: process.env.QWEN_CODE_LAUNCHER_PATH }));\n',
      );
      writeFileSync(launcherPath, '#!/bin/sh\n');
      chmodSync(launcherPath, 0o755);

      const output = execFileSync(process.execPath, [entryPath], {
        encoding: 'utf8',
        env: {
          ...process.env,
          QWEN_CODE_LAUNCHER_PATH: launcherPath,
        },
      });

      expect(JSON.parse(output)).toEqual({});
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('ignores malformed relaunch args in the npm bin wrapper', () => {
    const output = execFileSync(
      process.execPath,
      ['../../scripts/cli-entry.js', '--version'],
      {
        encoding: 'utf8',
        env: { ...process.env, QWEN_CODE_RELAUNCH_ARGS: 'not-json' },
      },
    );

    expect(output.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('prints CLI_VERSION from the npm bin wrapper version shortcut', () => {
    const output = execFileSync(
      process.execPath,
      ['../../scripts/cli-entry.js', '--version'],
      {
        encoding: 'utf8',
        env: { ...process.env, CLI_VERSION: '7.7.7-test' },
      },
    );

    expect(output).toBe('7.7.7-test\n');
  });

  it('reads package.json from the npm bin wrapper version shortcut', () => {
    const expectedVersion = JSON.parse(
      readFileSync('../../package.json', 'utf8'),
    ).version;
    const env = { ...process.env };
    delete env['CLI_VERSION'];

    const output = execFileSync(
      process.execPath,
      ['../../scripts/cli-entry.js', '--version'],
      {
        encoding: 'utf8',
        env,
      },
    );

    expect(output).toBe(`${expectedVersion}\n`);
  });

  it('resolves and pins managed updates from the configured home', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'qwen-managed-npm-'));
    const entryDir = path.join(tempDir, 'bootstrap');
    const entryPath = path.join(entryDir, 'cli-entry.mjs');
    const qwenHome = path.join(tempDir, 'custom', 'qwen');
    try {
      mkdirSync(entryDir, { recursive: true });
      copyFileSync('../../scripts/cli-entry.js', entryPath);
      const bootstrapId = createHash('sha256')
        .update(realpathSync(entryPath))
        .digest('hex')
        .slice(0, 16);
      const launcherRoot = path.join(qwenHome, 'updates', 'npm', bootstrapId);
      const packageRoot = path.join(
        launcherRoot,
        'versions',
        '2.0.0',
        'node_modules',
        '@qwen-code',
        'qwen-code',
      );
      mkdirSync(packageRoot, { recursive: true });
      writeFileSync(
        path.join(entryDir, 'cli.js'),
        "process.stdout.write(JSON.stringify({ build: 'base', pin: process.env.QWEN_CODE_MANAGED_NPM_PIN }));\n",
      );
      writeFileSync(
        path.join(entryDir, 'package.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          version: '1.0.0',
        }),
      );
      writeFileSync(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          version: '2.0.0',
        }),
      );
      writeFileSync(
        path.join(packageRoot, 'cli.js'),
        "process.stdout.write(JSON.stringify({ build: 'managed-2', managed: process.env.QWEN_CODE_MANAGED_NPM_UPDATE, launcher: process.env.QWEN_CODE_CLI, pin: process.env.QWEN_CODE_MANAGED_NPM_PIN, args: process.argv.slice(2) }));\n",
      );
      mkdirSync(launcherRoot, { recursive: true });
      const bootstrapStat = statSync(entryPath);

      mkdirSync(path.join(tempDir, '.qwen'), { recursive: true });
      writeFileSync(
        path.join(tempDir, '.qwen', '.env'),
        '\uFEFFQWEN_HOME: ~\\custom\\qwen\n',
      );
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: tempDir,
        USERPROFILE: tempDir,
        TMPDIR: tempDir,
        TEMP: tempDir,
        TMP: tempDir,
      };
      delete childEnv['QWEN_HOME'];
      delete childEnv['QWEN_CODE_MANAGED_NPM_PIN'];
      const baseSession = JSON.parse(
        execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
          encoding: 'utf8',
          env: childEnv,
        }),
      ) as { build: string; pin: string };
      expect(baseSession.build).toBe('base');

      writeFileSync(
        path.join(launcherRoot, 'active.json'),
        JSON.stringify({
          version: '2.0.0',
          bootstrap: realpathSync(entryPath),
          baseVersion: '1.0.0',
          bootstrapCtimeMs: bootstrapStat.ctimeMs,
        }),
      );
      expect(
        JSON.parse(
          execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
            encoding: 'utf8',
            env: {
              ...childEnv,
              QWEN_CODE_MANAGED_NPM_PIN: baseSession.pin,
            },
          }),
        ),
      ).toMatchObject({ build: 'base' });
      expect(
        JSON.parse(
          execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
            encoding: 'utf8',
            env: { ...childEnv, QWEN_HOME: '' },
          }),
        ),
      ).toMatchObject({ build: 'base' });

      writeFileSync(
        path.join(tempDir, '.qwen', '.env'),
        `QWEN_HOME:${qwenHome}\n`,
      );
      expect(
        JSON.parse(
          execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
            encoding: 'utf8',
            env: childEnv,
          }),
        ),
      ).toMatchObject({ build: 'base' });
      writeFileSync(
        path.join(tempDir, '.qwen', '.env'),
        `QWEN_HOME:   \nOTHER=${qwenHome}\n`,
      );
      expect(
        JSON.parse(
          execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
            encoding: 'utf8',
            env: childEnv,
          }),
        ),
      ).toMatchObject({ build: 'base' });
      writeFileSync(
        path.join(tempDir, '.qwen', '.env'),
        '\uFEFFQWEN_HOME: ~\\custom\\qwen\n',
      );
      const output = execFileSync(
        process.execPath,
        [entryPath, '--prompt', 'hello'],
        {
          encoding: 'utf8',
          env: childEnv,
        },
      );

      const managedSession = JSON.parse(output) as {
        build: string;
        managed: string;
        launcher: string;
        pin: string;
        args: string[];
      };
      expect(managedSession).toMatchObject({
        build: 'managed-2',
        managed: 'true',
        launcher: realpathSync(entryPath),
        args: ['--prompt', 'hello'],
      });
      writeFileSync(
        path.join(launcherRoot, 'active.json'),
        JSON.stringify({
          version: '3.0.0',
          bootstrap: realpathSync(entryPath),
          baseVersion: '1.0.0',
          bootstrapCtimeMs: bootstrapStat.ctimeMs,
        }),
      );
      expect(
        JSON.parse(
          execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
            encoding: 'utf8',
            env: {
              ...childEnv,
              QWEN_HOME: 'different-relative-home',
              QWEN_CODE_MANAGED_NPM_PIN: managedSession.pin,
            },
          }),
        ),
      ).toMatchObject({ build: 'managed-2' });
      writeFileSync(
        path.join(launcherRoot, 'active.json'),
        JSON.stringify({
          version: '2.0.0',
          bootstrap: realpathSync(entryPath),
          baseVersion: '1.0.0',
          bootstrapCtimeMs: bootstrapStat.ctimeMs,
        }),
      );

      const emptyHomeRoot = path.join(tempDir, 'empty-home');
      const emptyQwenHome = path.join(emptyHomeRoot, '.qwen');
      mkdirSync(emptyQwenHome, { recursive: true });
      renameSync(
        path.join(qwenHome, 'updates'),
        path.join(emptyQwenHome, 'updates'),
      );
      const emptyHomeEnv = {
        ...childEnv,
        HOME: '',
        USERPROFILE: '',
        HOMEDRIVE: '',
        HOMEPATH: '',
        TMPDIR: emptyHomeRoot,
        TEMP: emptyHomeRoot,
        TMP: emptyHomeRoot,
      };
      expect(
        JSON.parse(
          execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
            encoding: 'utf8',
            env: emptyHomeEnv,
          }),
        ),
      ).toMatchObject({
        build: 'managed-2',
        managed: 'true',
        launcher: realpathSync(entryPath),
        args: ['--prompt', 'hello'],
      });

      const replacement = `${entryPath}.replacement`;
      copyFileSync(entryPath, replacement);
      renameSync(replacement, entryPath);
      utimesSync(entryPath, bootstrapStat.atime, bootstrapStat.mtime);
      expect(statSync(entryPath).ctimeMs).not.toBe(bootstrapStat.ctimeMs);
      expect(
        JSON.parse(
          execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
            encoding: 'utf8',
            env: emptyHomeEnv,
          }),
        ),
      ).toMatchObject({ build: 'base' });

      writeFileSync(
        path.join(entryDir, 'package.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          version: '3.0.0',
        }),
      );
      expect(
        JSON.parse(
          execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
            encoding: 'utf8',
            env: {
              ...emptyHomeEnv,
              QWEN_CODE_MANAGED_NPM_UPDATE: 'true',
            },
          }),
        ),
      ).toMatchObject({ build: 'base' });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('falls through to cli.js when wrapper package.json lookup fails', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'qwen-cli-entry-'));
    const entryDir = path.join(tempDir, 'bin');
    try {
      mkdirSync(entryDir);
      copyFileSync(
        '../../scripts/cli-entry.js',
        path.join(entryDir, 'cli-entry.mjs'),
      );
      writeFileSync(
        path.join(entryDir, 'cli.js'),
        "process.stdout.write('fallback-cli\\n');\n",
      );
      const env = { ...process.env };
      delete env['CLI_VERSION'];

      const output = execFileSync(
        process.execPath,
        [path.join(entryDir, 'cli-entry.mjs'), '--version'],
        {
          encoding: 'utf8',
          env,
        },
      );

      expect(output).toBe('fallback-cli\n');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('copies the npm bin wrapper into the package instead of duplicating it', () => {
    const source = readFileSync('../../scripts/prepare-package.js', 'utf8');

    expect(source).toContain(
      "fs.copyFileSync(path.join(__dirname, 'cli-entry.js'), cliEntryPath)",
    );
    expect(source).not.toContain('const cliEntryContent = `');
  });

  it('keeps bootstrap top-level help commands aligned with config registrations', () => {
    const configSource = readFileSync('src/config/parse-arguments.ts', 'utf8');
    const commandNameByIdentifier = new Map([
      ['autofixPrCommand', 'autofix-pr'],
      ['reviewCommand', 'review'],
    ]);
    const registeredIdentifiers = [
      ...configSource.matchAll(/\.command\((\w+Command)\)/g),
    ].map((match) => match[1]!);
    const bootstrapCommands = new Set(
      TOP_LEVEL_COMMANDS.map(([command]) => command.split(' ')[0]),
    );

    expect(registeredIdentifiers).toHaveLength(commandNameByIdentifier.size);
    const registeredCommands = new Set([
      ...Object.values(commandMetadata).map(
        ({ command }) => command.split(' ')[0],
      ),
      ...registeredIdentifiers.map((identifier) =>
        commandNameByIdentifier.get(identifier),
      ),
    ]);
    expect(bootstrapCommands).toEqual(registeredCommands);

    const bootstrapDescriptions = Object.fromEntries(
      TOP_LEVEL_COMMANDS.map(([command, description]) => [
        command.split(' ')[0],
        description,
      ]),
    );
    for (const metadata of Object.values(serveCommandMetadata)) {
      expect(bootstrapDescriptions[metadata.command]).toBe(metadata.describe);
    }
  });

  it('keeps bootstrap MCP help commands aligned with MCP registrations', () => {
    const mcpSource = readFileSync('src/commands/mcp.ts', 'utf8');
    const commandNameByIdentifier = new Map([
      ['addCommand', 'add'],
      ['removeCommand', 'remove'],
      ['listCommand', 'list'],
      ['reconnectCommand', 'reconnect'],
      ['approveCommand', 'approve'],
      ['rejectCommand', 'reject'],
    ]);
    const registeredIdentifiers = [
      ...mcpSource.matchAll(/\.command\((\w+Command)\)/g),
    ].map((match) => match[1]!);
    const bootstrapCommands = new Set(
      MCP_COMMANDS.map(([command]) => command.split(' ')[0]),
    );

    expect(registeredIdentifiers).toHaveLength(commandNameByIdentifier.size);
    for (const identifier of registeredIdentifiers) {
      const commandName = commandNameByIdentifier.get(identifier);
      expect(commandName, `missing mapping for ${identifier}`).toBeDefined();
      expect(bootstrapCommands).toContain(commandName);
    }
  });
});

describe('bootstrap error handling', () => {
  const nodeVersion = Object.getOwnPropertyDescriptor(
    process.versions,
    'node',
  )!;
  const bunVersion = Object.getOwnPropertyDescriptor(process.versions, 'bun');
  const savedEnv = {
    NO_COLOR: process.env['NO_COLOR'],
  };

  let stderr: string[];

  beforeEach(() => {
    Object.defineProperty(process.versions, 'node', { value: '26.12.1' });
    delete process.versions['bun'];
    vi.stubEnv(CHECKED_NODE_VERSION_ENV, undefined);
    vi.stubEnv('QWEN_CODE_NO_RELAUNCH', undefined);
    stderr = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation(((code) => {
      throw new Error(`process.exit:${String(code)}`);
    }) as typeof process.exit);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    Object.defineProperty(process.versions, 'node', nodeVersion);
    if (bunVersion) {
      Object.defineProperty(process.versions, 'bun', bunVersion);
    } else {
      delete process.versions['bun'];
    }
    if (savedEnv.NO_COLOR === undefined) {
      delete process.env['NO_COLOR'];
    } else {
      process.env['NO_COLOR'] = savedEnv.NO_COLOR;
    }
    vi.restoreAllMocks();
  });

  it.each([
    '24.0.0',
    '24.9.0',
    '24.13.0',
    '24.13.1',
    '24.13.2',
    '24.15.0',
    '24.16.0',
    '24.16.1',
    '24.22.0',
    '24.22.1',
    '24.22.1+build.1',
    '25.0.0',
    '25.1.0',
    '25.8.0',
    '25.9.0',
    '25.9.0+build.1',
  ])(
    'warns on Node %s before continuing startup without changing stdout',
    async (node) => {
      Object.defineProperty(process.versions, 'node', { value: node });
      vi.spyOn(process, 'on').mockReturnValue(process);
      const stdout = vi.spyOn(process.stdout, 'write');
      const handleError = vi.fn();
      const run = vi.fn(async () => {
        expect(stderr).toHaveLength(1);
        expect(stderr[0]).toContain(`Node.js ${node}`);
        expect(stderr[0]).toContain('Upgrade to Node.js 26.12.1');
        expect(stderr[0]).toContain('will continue normally');
        expect(stderr[0]).toContain('issues/15165');
      });

      await runCliEntryPoint(run, handleError);

      expect(run).toHaveBeenCalledOnce();
      expect(handleError).not.toHaveBeenCalled();
      expect(process.exit).not.toHaveBeenCalled();
      expect(stdout).not.toHaveBeenCalled();
    },
  );

  it.each([
    '22.22.1',
    '22.23.4',
    '23.0.0',
    '23.11.1',
    '23.99.0',
    '24.22.2',
    '24.23.0',
    '24.99.0',
    '25.9.1',
    '25.10.0',
    '26.0.0',
    '26.12.1',
    '27.0.0',
    '24.0.0-rc.1',
    '24.13.1-nightly',
    '24.22.1-rc.1',
    '25.0.0-rc.1',
    '25.8.0-nightly',
    '25.9.0-rc.1',
    'invalid',
  ])(
    'does not warn on Node %s outside the reviewed stable ranges',
    async (node) => {
      Object.defineProperty(process.versions, 'node', { value: node });
      vi.spyOn(process, 'on').mockReturnValue(process);
      const run = vi.fn(async () => {});

      await runCliEntryPoint(run);

      expect(run).toHaveBeenCalledOnce();
      expect(stderr).toEqual([]);
      expect(process.exit).not.toHaveBeenCalled();
    },
  );

  it.each(['24.13.1', '25.9.0'])(
    'does not apply the V8 warning to Bun reporting Node %s',
    async (node) => {
      Object.defineProperty(process.versions, 'node', { value: node });
      Object.defineProperty(process.versions, 'bun', {
        value: '1.3.0',
        configurable: true,
      });
      vi.spyOn(process, 'on').mockReturnValue(process);
      const run = vi.fn(async () => {});

      await runCliEntryPoint(run);

      expect(run).toHaveBeenCalledOnce();
      expect(stderr).toEqual([]);
    },
  );

  it.each(['24.13.1', '25.9.0'])(
    'consumes the Node %s relaunch marker without repeating the warning',
    async (node) => {
      Object.defineProperty(process.versions, 'node', { value: node });
      vi.stubEnv(CHECKED_NODE_VERSION_ENV, node);
      vi.spyOn(process, 'on').mockReturnValue(process);
      const run = vi.fn(async () => {
        expect(process.env[CHECKED_NODE_VERSION_ENV]).toBeUndefined();
      });

      await runCliEntryPoint(run);

      expect(run).toHaveBeenCalledOnce();
      expect(stderr).toEqual([]);
    },
  );

  it.each([
    ['24.13.1', undefined],
    ['24.13.1', '24.22.1'],
    ['25.9.0', undefined],
    ['25.9.0', '24.22.1'],
  ])(
    'warns on Node %s when relaunch is disabled and the checked version is %s',
    async (node, checkedVersion) => {
      Object.defineProperty(process.versions, 'node', { value: node });
      vi.stubEnv('QWEN_CODE_NO_RELAUNCH', 'true');
      vi.stubEnv(CHECKED_NODE_VERSION_ENV, checkedVersion);
      vi.spyOn(process, 'on').mockReturnValue(process);
      const run = vi.fn(async () => {});

      await runCliEntryPoint(run);

      expect(run).toHaveBeenCalledOnce();
      expect(stderr).toHaveLength(1);
      expect(stderr[0]).toContain('Upgrade to Node.js 26.12.1');
      expect(process.env[CHECKED_NODE_VERSION_ENV]).toBeUndefined();
      expect(process.exit).not.toHaveBeenCalled();
    },
  );

  it('prints FatalError messages before waiting for stdout', async () => {
    process.env['NO_COLOR'] = '1';
    vi.mocked(exitAfterStdout).mockImplementationOnce((code) => {
      const output = stderr.join('');
      expect(output).toContain('fatal boom');
      expect(output).not.toContain('\x1b[31m');
      return process.exit(code);
    });

    await expect(
      handleCriticalError(new FatalError('fatal boom', 42)),
    ).rejects.toThrow('process.exit:42');
  });

  it('prints FatalError messages in red when color is enabled', async () => {
    delete process.env['NO_COLOR'];

    await expect(
      handleCriticalError(new FatalError('fatal color', 42)),
    ).rejects.toThrow('process.exit:42');

    expect(stderr.join('')).toContain('\x1b[31mfatal color\x1b[0m');
  });

  it('exits AlreadyReportedError without printing another error', async () => {
    await expect(
      handleCriticalError(new AlreadyReportedError('already printed', 7)),
    ).rejects.toThrow('process.exit:7');

    expect(stderr.join('')).toBe('');
    expect(exitAfterStdout).toHaveBeenCalledWith(7);
  });

  it('prints unexpected errors before waiting for stdout', async () => {
    vi.mocked(exitAfterStdout).mockImplementationOnce((code) => {
      const output = stderr.join('');
      expect(output).toContain('An unexpected critical error occurred:');
      expect(output).toContain('generic boom');
      return process.exit(code);
    });

    await expect(
      handleCriticalError(new Error('generic boom')),
    ).rejects.toThrow('process.exit:1');
  });

  it('recognizes expected PTY race errors', () => {
    expect(
      isExpectedPtyRaceError(
        Object.assign(new Error('read EIO'), { code: 'EIO' }),
      ),
    ).toBe(true);
    expect(isExpectedPtyRaceError(new Error('read EAGAIN'))).toBe(true);
    expect(
      isExpectedPtyRaceError(
        new Error('Cannot resize a pty that has already exited'),
      ),
    ).toBe(true);
    expect(isExpectedPtyRaceError(new Error('other failure'))).toBe(false);
  });

  it('wires uncaughtException PTY race suppression without exiting', async () => {
    let uncaughtHandler: ((error: Error) => void) | undefined;
    vi.spyOn(process, 'on').mockImplementation(((
      event: string | symbol,
      listener: (...args: unknown[]) => void,
    ) => {
      if (event === 'uncaughtException') {
        uncaughtHandler = listener as (error: Error) => void;
      }
      return process;
    }) as typeof process.on);

    await runCliEntryPoint(vi.fn(async () => {}));

    expect(uncaughtHandler).toBeDefined();
    uncaughtHandler?.(Object.assign(new Error('read EIO'), { code: 'EIO' }));
    expect(process.exit).not.toHaveBeenCalled();
    expect(stderr.join('')).toBe('');
  });

  it('routes run failures through the critical error handler', async () => {
    const error = new Error('run failed');
    const run = vi.fn(async () => {
      throw error;
    });
    const handleError = vi.fn(async () => {});

    await runCliEntryPoint(run, handleError);

    expect(handleError).toHaveBeenCalledWith(error);
  });

  it('reports when the critical error handler itself fails', async () => {
    const run = vi.fn(async () => {
      throw new Error('run failed');
    });
    const handleError = vi.fn(async () => {
      throw new Error('handler failed');
    });

    await expect(runCliEntryPoint(run, handleError)).rejects.toThrow(
      'process.exit:1',
    );

    const output = stderr.join('');
    expect(output).toContain('Original error:');
    expect(output).toContain('run failed');
    expect(output).toContain('Error handler failed:');
    expect(output).toContain('handler failed');
  });

  it('installs the CLI serve host before the CLI runs', async () => {
    resetServeHost();
    let host: ServeHost | undefined;

    await runCliEntryPoint(async () => {
      host = getServeHost();
    });

    expect(host).toBe(cliServeHost);
    resetServeHost();
  });

  it('wires stampCliEntryEnv into the entry point', () => {
    const source = readFileSync('src/cli.ts', 'utf8');
    const entryPoint = source.slice(
      source.indexOf('export async function runCliEntryPoint'),
    );
    expect(entryPoint).toContain('stampCliEntryEnv()');
    // "First thing in runCliEntryPoint" is the property the doc relies on: the
    // stamp must land before the CLI runs, not merely somewhere in the body —
    // a stamp moved below `await run()` would still pass a contains() check.
    expect(entryPoint.indexOf('stampCliEntryEnv()')).toBeLessThan(
      entryPoint.indexOf('await run()'),
    );
  });
});

describe('shared top-level option definitions', () => {
  it('keeps every definition typed and described so yargs renders them', () => {
    // TOP_LEVEL_HELP_OPTIONS is the union both help builders consume, so one
    // pass covers every definition in the global and default-command maps.
    for (const [name, config] of TOP_LEVEL_HELP_OPTIONS) {
      expect(config.type, `${name} is missing a type`).toBeDefined();
      expect(
        typeof config.description,
        `${name} is missing a description`,
      ).toBe('string');
    }
  });
});
