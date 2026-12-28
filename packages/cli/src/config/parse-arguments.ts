/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { registerTopLevelCommands } from '../commands/register-top-level-commands.js';
import { FatalConfigError } from '@qwen-code/qwen-code-core/utils/errors.js';
import { OutputFormat } from '@qwen-code/qwen-code-core/output/types.js';
import {
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { resolveAcpChannelFallback } from './acp-channel-fallback.js';
import yargs, { type Argv } from 'yargs';
import { hideBin } from 'yargs/helpers';
import {
  TOP_LEVEL_GLOBAL_OPTIONS,
  DEFAULT_COMMAND,
  DEFAULT_COMMAND_DESC,
  DEFAULT_COMMAND_OPTIONS,
  QUERY_POSITIONAL,
  TOP_LEVEL_DEPRECATED_OPTIONS,
  TOP_LEVEL_USAGE,
} from './top-level-options.js';
import { getCliVersion } from '../utils/version.js';
import { BWRAP_MIGRATION_MESSAGE } from './execution-sandbox-settings.js';
import { isValidSessionId } from './session-id.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import type { CliArgs } from './config.js';

export async function parseArguments(): Promise<CliArgs> {
  let rawArgv = hideBin(process.argv);

  // hack: if the first argument is the CLI entry point, remove it
  if (
    rawArgv.length > 0 &&
    (rawArgv[0].endsWith('/dist/qwen-cli/cli.js') ||
      rawArgv[0].endsWith('/dist/cli.js') ||
      rawArgv[0].endsWith('/dist/cli/cli.js'))
  ) {
    rawArgv = rawArgv.slice(1);
  }

  const yargsInstance = yargs(rawArgv)
    .locale('en')
    .scriptName('qwen')
    .usage(TOP_LEVEL_USAGE)
    .option('telemetry', TOP_LEVEL_GLOBAL_OPTIONS.telemetry)
    .option('telemetry-target', TOP_LEVEL_GLOBAL_OPTIONS['telemetry-target'])
    .option(
      'telemetry-otlp-endpoint',
      TOP_LEVEL_GLOBAL_OPTIONS['telemetry-otlp-endpoint'],
    )
    .option(
      'telemetry-otlp-protocol',
      TOP_LEVEL_GLOBAL_OPTIONS['telemetry-otlp-protocol'],
    )
    .option(
      'telemetry-log-prompts',
      TOP_LEVEL_GLOBAL_OPTIONS['telemetry-log-prompts'],
    )
    .option('telemetry-outfile', TOP_LEVEL_GLOBAL_OPTIONS['telemetry-outfile'])
    .option('debug', TOP_LEVEL_GLOBAL_OPTIONS.debug)
    .option('bare', TOP_LEVEL_GLOBAL_OPTIONS.bare)
    .option('safe-mode', TOP_LEVEL_GLOBAL_OPTIONS['safe-mode'])
    .option('proxy', TOP_LEVEL_GLOBAL_OPTIONS.proxy)
    .option('insecure', TOP_LEVEL_GLOBAL_OPTIONS.insecure)
    .option('chat-recording', TOP_LEVEL_GLOBAL_OPTIONS['chat-recording'])
    .command(DEFAULT_COMMAND, DEFAULT_COMMAND_DESC, (yargsInstance: Argv) =>
      yargsInstance
        .positional('query', QUERY_POSITIONAL)
        .option('model', DEFAULT_COMMAND_OPTIONS.model)
        .option('reasoning-effort', DEFAULT_COMMAND_OPTIONS['reasoning-effort'])
        .option('advisor', DEFAULT_COMMAND_OPTIONS.advisor)
        .option('workflow-mode', DEFAULT_COMMAND_OPTIONS['workflow-mode'])
        .option('fallback-model', {
          ...DEFAULT_COMMAND_OPTIONS['fallback-model'],
          string: true,
          coerce: (models: string[]) =>
            models
              .flatMap((m) => m.split(',').map((s) => s.trim()))
              .filter(Boolean),
        })
        .option('prompt', DEFAULT_COMMAND_OPTIONS.prompt)
        .option(
          'prompt-interactive',
          DEFAULT_COMMAND_OPTIONS['prompt-interactive'],
        )
        .option('system-prompt', DEFAULT_COMMAND_OPTIONS['system-prompt'])
        .option(
          'append-system-prompt',
          DEFAULT_COMMAND_OPTIONS['append-system-prompt'],
        )
        .option('output-style', DEFAULT_COMMAND_OPTIONS['output-style'])
        .option('sandbox', DEFAULT_COMMAND_OPTIONS.sandbox)
        .middleware((argv) => {
          if (argv['sandbox'] === 'bwrap')
            throw new FatalConfigError(BWRAP_MIGRATION_MESSAGE);
        }, true)
        .option('sandbox-image', DEFAULT_COMMAND_OPTIONS['sandbox-image'])
        .option('yolo', DEFAULT_COMMAND_OPTIONS.yolo)
        .option('approval-mode', DEFAULT_COMMAND_OPTIONS['approval-mode'])
        .option('acp', DEFAULT_COMMAND_OPTIONS.acp)
        .option('experimental-acp', {
          type: 'boolean' as const,
          description:
            'Starts the agent in ACP mode (deprecated, use --acp instead)',
          hidden: true,
        })
        .option('acp-execution-engine', {
          type: 'string' as const,
          choices: ['managed'] as const,
          description:
            'Private to qwen serve: the execution engine this ACP host runs',
          hidden: true,
        })
        .option('experimental-skills', {
          type: 'boolean' as const,
          description:
            'Deprecated: Skills are now enabled by default. This flag is ignored.',
          hidden: true,
        })
        .option('experimental-lsp', DEFAULT_COMMAND_OPTIONS['experimental-lsp'])
        .option(
          'restore-ask-user-question',
          DEFAULT_COMMAND_OPTIONS['restore-ask-user-question'],
        )
        .option('channel', DEFAULT_COMMAND_OPTIONS.channel)
        .option('allowed-mcp-server-names', {
          ...DEFAULT_COMMAND_OPTIONS['allowed-mcp-server-names'],
          string: true,
          coerce: (mcpServerNames: string[]) =>
            // Handle comma-separated values
            mcpServerNames.flatMap((mcpServerName) =>
              mcpServerName.split(',').map((m) => m.trim()),
            ),
        })
        .option('disable-mcp-server', {
          ...DEFAULT_COMMAND_OPTIONS['disable-mcp-server'],
          string: true,
          coerce: (disabledServerNames: string[]) =>
            // Handle comma-separated values
            disabledServerNames.flatMap((disabledServerName) =>
              disabledServerName.split(',').map((m) => m.trim()),
            ),
        })
        .option('mcp-config', DEFAULT_COMMAND_OPTIONS['mcp-config'])
        .option('allowed-tools', {
          ...DEFAULT_COMMAND_OPTIONS['allowed-tools'],
          string: true,
          coerce: (tools: string[]) =>
            // Handle comma-separated values
            tools.flatMap((tool) => tool.split(',').map((t) => t.trim())),
        })
        .option('extensions', {
          ...DEFAULT_COMMAND_OPTIONS.extensions,
          string: true,
          coerce: (extensions: string[]) =>
            // Handle comma-separated values
            extensions.flatMap((extension) =>
              extension.split(',').map((e) => e.trim()),
            ),
        })
        .option('list-extensions', DEFAULT_COMMAND_OPTIONS['list-extensions'])
        .option('include-directories', {
          ...DEFAULT_COMMAND_OPTIONS['include-directories'],
          string: true,
          coerce: (dirs: string[]) =>
            // Handle comma-separated values
            dirs.flatMap((dir) => dir.split(',').map((d) => d.trim())),
        })
        .option('openai-logging', DEFAULT_COMMAND_OPTIONS['openai-logging'])
        .option(
          'openai-logging-dir',
          DEFAULT_COMMAND_OPTIONS['openai-logging-dir'],
        )
        .option('openai-api-key', DEFAULT_COMMAND_OPTIONS['openai-api-key'])
        .option('openai-base-url', DEFAULT_COMMAND_OPTIONS['openai-base-url'])
        .option('screen-reader', DEFAULT_COMMAND_OPTIONS['screen-reader'])
        .option('input-format', DEFAULT_COMMAND_OPTIONS['input-format'])
        .option('output-format', DEFAULT_COMMAND_OPTIONS['output-format'])
        .option(
          'include-partial-messages',
          DEFAULT_COMMAND_OPTIONS['include-partial-messages'],
        )
        .option('json-fd', DEFAULT_COMMAND_OPTIONS['json-fd'])
        .option('json-file', DEFAULT_COMMAND_OPTIONS['json-file'])
        .option('json-schema', DEFAULT_COMMAND_OPTIONS['json-schema'])
        .option('input-file', DEFAULT_COMMAND_OPTIONS['input-file'])
        .option('continue', DEFAULT_COMMAND_OPTIONS.continue)
        .option('resume', DEFAULT_COMMAND_OPTIONS.resume)
        .option('session-id', DEFAULT_COMMAND_OPTIONS['session-id'])
        .option('fork-session', DEFAULT_COMMAND_OPTIONS['fork-session'])
        .option('sandbox-session-id', {
          type: 'string' as const,
          hidden: true,
        })
        .option('worktree', DEFAULT_COMMAND_OPTIONS.worktree)
        .option(
          'max-session-turns',
          DEFAULT_COMMAND_OPTIONS['max-session-turns'],
        )
        .option('max-wall-time', DEFAULT_COMMAND_OPTIONS['max-wall-time'])
        .option('max-tool-calls', DEFAULT_COMMAND_OPTIONS['max-tool-calls'])
        .option(
          'max-subagent-depth',
          DEFAULT_COMMAND_OPTIONS['max-subagent-depth'],
        )
        .option('core-tools', {
          ...DEFAULT_COMMAND_OPTIONS['core-tools'],
          string: true,
          coerce: (tools: string[]) =>
            tools.flatMap((tool) => tool.split(',').map((t) => t.trim())),
        })
        .option('exclude-tools', {
          ...DEFAULT_COMMAND_OPTIONS['exclude-tools'],
          string: true,
          coerce: (tools: string[]) =>
            tools.flatMap((tool) => tool.split(',').map((t) => t.trim())),
        })
        .option('disabled-slash-commands', {
          ...DEFAULT_COMMAND_OPTIONS['disabled-slash-commands'],
          string: true,
          coerce: (names: string[]) =>
            names.flatMap((n) => n.split(',').map((t) => t.trim())),
        })
        .option('auth-type', DEFAULT_COMMAND_OPTIONS['auth-type'])
        // Ensure validation flows through .fail() for clean UX
        .fail((msg: string, err: Error | undefined, yargs: Argv) => {
          if (err instanceof FatalConfigError) throw err;
          writeStderrLine(msg || err?.message || 'Unknown error');
          yargs.showHelp();
          process.exit(1);
        })
        .check((argv: { [x: string]: unknown }) => {
          // The 'query' positional can be a string (for one arg) or string[] (for multiple).
          // This guard safely checks if any positional argument was provided.
          const query = argv['query'] as string | string[] | undefined;
          const hasPositionalQuery = Array.isArray(query)
            ? query.length > 0
            : !!query;

          if (argv['prompt'] && hasPositionalQuery) {
            return 'Cannot use both a positional prompt and the --prompt (-p) flag together';
          }
          if (argv['prompt'] && argv['promptInteractive']) {
            return 'Cannot use both --prompt (-p) and --prompt-interactive (-i) together';
          }
          if (argv['yolo'] && argv['approvalMode']) {
            return 'Cannot use both --yolo (-y) and --approval-mode together. Use --approval-mode=yolo instead.';
          }
          if (
            argv['includePartialMessages'] &&
            argv['outputFormat'] !== OutputFormat.STREAM_JSON
          ) {
            return '--include-partial-messages requires --output-format stream-json';
          }
          if (
            argv['inputFormat'] === 'stream-json' &&
            argv['outputFormat'] !== OutputFormat.STREAM_JSON
          ) {
            return '--input-format stream-json requires --output-format stream-json';
          }
          if (argv['continue'] && argv['resume']) {
            return 'Cannot use both --continue and --resume together. Use --continue to resume the latest session, or --resume <sessionId> to resume a specific session.';
          }
          const hasResume = argv['resume'] !== undefined;
          if (argv['sessionId'] && (argv['continue'] || hasResume)) {
            return 'Cannot use --session-id with --continue or --resume. Use --session-id to start a new session with a specific ID, or use --continue/--resume to resume an existing session.';
          }
          if (argv['forkSession'] && !(argv['continue'] || hasResume)) {
            return '--fork-session must be used with --resume or --continue.';
          }
          if (
            argv['sandboxSessionId'] &&
            (argv['sessionId'] || argv['continue'] || argv['resume'])
          ) {
            return 'Cannot use internal --sandbox-session-id with --session-id, --continue, or --resume.';
          }
          if (
            argv['sessionId'] &&
            !isValidSessionId(argv['sessionId'] as string)
          ) {
            return `Invalid --session-id: "${argv['sessionId']}". Must be a valid UUID (e.g., "123e4567-e89b-12d3-a456-426614174000").`;
          }
          if (
            argv['sandboxSessionId'] &&
            !isValidSessionId(argv['sandboxSessionId'] as string)
          ) {
            return `Invalid --sandbox-session-id: "${argv['sandboxSessionId']}". Must be a valid UUID (e.g., "123e4567-e89b-12d3-a456-426614174000").`;
          }
          const reasoningEffort = argv['reasoningEffort'];
          if (reasoningEffort !== undefined) {
            // A repeated option arrives as an array; only one tier can name
            // this run's selection.
            if (Array.isArray(reasoningEffort)) {
              return `Cannot repeat --reasoning-effort; pass a single tier: ${REASONING_EFFORT_TIERS.join(', ')}.`;
            }
            if (
              !REASONING_EFFORT_TIERS.includes(
                reasoningEffort as ReasoningEffort,
              )
            ) {
              return `Invalid --reasoning-effort value: "${reasoningEffort}". Choose one of: ${REASONING_EFFORT_TIERS.join(', ')}.`;
            }
            if (argv['promptInteractive'] !== undefined) {
              return '--reasoning-effort cannot be used with --prompt-interactive (-i); the tier applies to a one-shot non-interactive run.';
            }
            if (argv['acp'] || argv['experimentalAcp']) {
              return '--reasoning-effort cannot be used with --acp; the ACP protocol carries its own per-session reasoning selection.';
            }
            if (argv['inputFormat'] === 'stream-json') {
              return '--reasoning-effort cannot be used with --input-format stream-json; the tier applies to an ordinary text-input run.';
            }
            // Same stdin allowance as --json-schema: a piped prompt is an
            // ordinary headless run, a TTY with no prompt is not.
            if (!argv['prompt'] && !hasPositionalQuery && process.stdin.isTTY) {
              return '--reasoning-effort only applies to non-interactive mode; pass a prompt via -p, as a positional argument, or piped via stdin.';
            }
          }
          // --resume accepts either a session UUID or a custom title
          if (argv['jsonFd'] != null && argv['jsonFile'] != null) {
            return '--json-fd and --json-file are mutually exclusive. Use one or the other.';
          }
          if (argv['jsonSchema']) {
            if (argv['promptInteractive']) {
              return '--json-schema cannot be used with --prompt-interactive (-i); structured output only terminates the non-interactive flow.';
            }
            if (argv['inputFormat'] === 'stream-json') {
              // The "first valid structured_output call ends the session"
              // contract assumes a single one-shot prompt. Stream-json
              // input keeps the process open waiting for more protocol
              // messages, so terminating on the first call would silently
              // drop subsequent prompts. Refuse the combination here
              // rather than letting the run race to whichever message
              // wins.
              return '--json-schema cannot be used with --input-format stream-json; the "first structured_output call ends the session" contract is incompatible with the long-lived stream-json input protocol.';
            }
            if (argv['acp'] || argv['experimentalAcp']) {
              // ACP runs an external IDE/Zed protocol on its own turn loop
              // (runAcpAgent), which doesn't honour the synthetic
              // structured_output contract. Without this check the tool
              // would register but its "session ends now" llmContent would
              // just be relayed back into the ACP chat, leaving the run
              // open and silently ignoring --json-schema.
              return '--json-schema cannot be used with --acp; structured output is only honoured by the headless non-interactive flow.';
            }
            const hasPrompt = !!argv['prompt'];
            const query = argv['query'] as string | string[] | undefined;
            const hasPositionalQuery = Array.isArray(query)
              ? query.length > 0
              : !!query;
            // Allow stdin piping (`echo "..." | qwen --json-schema ...`):
            // when stdin is not a TTY, the prompt is supplied via the pipe
            // and headless mode runs normally. Only reject true interactive
            // invocations with neither flag nor positional nor pipe — the
            // synthetic tool's "session ends now" llmContent has no
            // termination handler in the TUI loop, so silently launching
            // the TUI would strand the run.
            const stdinIsPiped = !process.stdin.isTTY;
            if (!hasPrompt && !hasPositionalQuery && !stdinIsPiped) {
              return '--json-schema only applies to non-interactive mode; pass a prompt via -p, as a positional argument, or piped via stdin.';
            }
          }
          return true;
        }),
    );

  await registerTopLevelCommands(yargsInstance, rawArgv);

  // /review skill helpers (presubmit checks, cleanup). The module pulls in
  // every review subcommand, so it is only loaded when it can match.
  if (rawArgv.includes('review')) {
    const { reviewCommand } = await import('../commands/review.js');
    yargsInstance.command(reviewCommand);
  }
  if (rawArgv.includes('autofix-pr')) {
    const { autofixPrCommand } = await import('../commands/autofix-pr.js');
    yargsInstance.command(autofixPrCommand);
  }

  for (const [option, message] of Object.entries(
    TOP_LEVEL_DEPRECATED_OPTIONS,
  )) {
    yargsInstance.deprecateOption(option, message);
  }

  yargsInstance
    .version(await getCliVersion()) // This will enable the --version flag based on package.json
    .alias('v', 'version')
    .help()
    .alias('h', 'help')
    .strict()
    .demandCommand(0, 0)
    .fail((message, error, parser) => {
      if (error instanceof FatalConfigError) throw error;
      writeStderrLine(message || error?.message || 'Unknown argument error');
      parser.showHelp();
      process.exit(1);
    }); // Allow base command to run with no subcommands

  yargsInstance.wrap(yargsInstance.terminalWidth());
  const result = await yargsInstance.parse();

  // If yargs handled --help/--version it will have exited; nothing to do here.

  // Handle case where MCP subcommands are executed - they should exit the process
  // and not return to main CLI logic
  if (
    result._.length > 0 &&
    (result._[0] === 'mcp' ||
      result._[0] === 'backup' ||
      result._[0] === 'memory' ||
      result._[0] === 'extensions' ||
      result._[0] === 'auth' ||
      result._[0] === 'hooks' ||
      result._[0] === 'channel' ||
      result._[0] === 'review' ||
      result._[0] === 'autofix-pr' ||
      result._[0] === 'sessions' ||
      result._[0] === 'daemon' ||
      result._[0] === 'attach' ||
      result._[0] === 'agents' ||
      result._[0] === 'board' ||
      result._[0] === 'batch' ||
      result._[0] === 'update' ||
      result._[0] === 'sandbox' ||
      result._[0] === 'worker')
  ) {
    // Note: `serve` is intentionally NOT in this list. Its handler blocks
    // forever (after the listener is up); SIGINT/SIGTERM in runQwenServe
    // drives shutdown. Hitting `process.exit(0)` here would kill the daemon.
    // MCP/Extensions/Auth/Hooks/Channel/Review/Daemon/Batch commands handle
    // their own execution and exit. Returning here would let the main
    // interactive flow run, which would prompt for stdin input despite the
    // user having already invoked a subcommand. `batch` must be here for a
    // second reason: the main flow below relaunches the process for a larger
    // heap, and a second parse would run the subcommand handler again —
    // submitting (and billing) a duplicate batch job whose id the user never
    // sees.
    process.exit(process.exitCode ?? 0);
  }

  // Normalize query args: handle both quoted "@path file" and unquoted @path file
  const queryArg = (result as { query?: string | string[] | undefined }).query;
  const q: string | undefined = Array.isArray(queryArg)
    ? queryArg.join(' ')
    : queryArg;

  // Route positional args: explicit -i flag -> interactive; else -> one-shot (even for @commands)
  if (q && !result['prompt']) {
    const hasExplicitInteractive =
      result['promptInteractive'] === '' || !!result['promptInteractive'];
    if (hasExplicitInteractive) {
      result['promptInteractive'] = q;
    } else {
      result['prompt'] = q;
    }
  }

  // Keep CliArgs.query as a string for downstream typing
  (result as Record<string, unknown>)['query'] = q || undefined;

  // The import format is now only controlled by settings.memoryImportFormat
  // We no longer accept it as a CLI argument

  // Handle deprecated --experimental-acp flag
  if (result['experimentalAcp']) {
    writeStderrLine(
      '\x1b[33m⚠ Warning: --experimental-acp is deprecated and will be removed in a future release. Please use --acp instead.\x1b[0m',
    );
    // Map experimental-acp to acp if acp is not explicitly set
    if (!result['acp']) {
      (result as Record<string, unknown>)['acp'] = true;
    }
  }

  // Apply ACP fallback: if acp or experimental-acp is present but no explicit
  // --channel, attribute the launch — daemon-spawned children carry the serve
  // marker, the Tauri desktop shell additionally sets QWEN_CODE_DESKTOP.
  if ((result['acp'] || result['experimentalAcp']) && !result['channel']) {
    (result as Record<string, unknown>)['channel'] =
      resolveAcpChannelFallback();
  }

  return result as unknown as CliArgs;
}
