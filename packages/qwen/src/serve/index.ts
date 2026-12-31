/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { setServeHost } from '@qwen-code/serve/host.js';
import type { ServeArgs } from '@qwen-code/serve/types.js';
import type { WorkerRole } from '@qwen-code/serve/worker-roles.js';
import type { Argv, CommandModule } from 'yargs';
import { assertNoLegacyToolNamesForServe } from './legacy-tool-preflight.js';
import { qwenServeHost } from './serve-host.js';
import {
  describeUnsupportedRole,
  describeUnsupportedServeOption,
} from './unsupported-options.js';

/** Runs `qwen serve`, `qwen daemon` or a worker the daemon started. */
export async function runServeEntry(
  argv: readonly string[],
  role: WorkerRole | undefined,
): Promise<void> {
  try {
    setServeHost(qwenServeHost);
    if (role) rejectUnsupported(describeUnsupportedRole(argv[0]!));
    if (role?.skipsStartup) {
      await role.run();
      return;
    }
    // Credentials of the session this process was started from. Nothing here
    // uses them, and every child would inherit them.
    delete process.env['QWEN_CODE_MESSAGING_SOCKET'];
    delete process.env['QWEN_CODE_MESSAGING_TOKEN'];
    if (!role && argv[0] === 'serve') {
      await runServe(argv);
      return;
    }
    // Only `qwen serve` reads this one, and it deletes it itself.
    delete process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'];
    if (role) {
      await role.run();
      return;
    }
    const { daemonCommand } = await import(
      '@qwen-code/serve/support/commands/daemon.js'
    );
    await (await createParser(argv)).command(daemonCommand).parseAsync();
    process.exit();
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    const code = (error as { exitCode?: unknown } | null)?.exitCode;
    process.exit(typeof code === 'number' ? code : 1);
  }
}

async function runServe(argv: readonly string[]): Promise<void> {
  process.on('uncaughtException', handleUncaughtException);
  // This CLI's child does not speak the standby handshake, so every pre-warmed
  // child would time out and be started again.
  process.env['QWEN_SERVE_ACP_STANDBY'] = '0';
  const { parseServeFastPathArgs, tryRunServeFastPath } = await import(
    '@qwen-code/serve/fast-path.js'
  );
  const parsed = parseServeFastPathArgs(argv);
  let checkedLegacyToolNames = false;
  if (parsed.kind === 'serve') {
    rejectUnsupported(describeUnsupportedServeOption(parsed.options));
    await assertNoLegacyToolNamesForServe(parsed.options.workspace);
    checkedLegacyToolNames = true;
  }
  if (await tryRunServeFastPath(argv)) return;

  const { serveCommand } = await import(
    '@qwen-code/serve/support/commands/serve.js'
  );
  const command: CommandModule<unknown, ServeArgs> = {
    ...serveCommand,
    handler: async (args) => {
      rejectUnsupported(
        describeUnsupportedServeOption({
          ...args,
          openaiLoggingDir: args['openai-logging-dir'],
          experimentalPairedEngines: args['experimental-paired-engines'],
          standbyOnly: args['standby-only'],
          standbyPoolSize: args['standby-pool-size'],
          standbyReplenish: args['standby-replenish'],
        }),
      );
      if (
        !checkedLegacyToolNames &&
        args['managed-web-config'] === undefined &&
        !args['managed-only']
      ) {
        await assertNoLegacyToolNamesForServe(args.workspace);
      }
      return serveCommand.handler(args);
    },
  };
  await (await createParser(argv)).command(command).parseAsync();
}

function rejectUnsupported(reason: string | undefined): void {
  if (reason) throw new Error(reason);
}

async function createParser(argv: readonly string[]): Promise<Argv> {
  // The daemon reads QWEN_HOME and QWEN_RUNTIME_DIR from the user's .env, so the
  // commands must too, or they look for its records in another directory.
  const { preResolveServeFastPathHomeEnvOverrides } = await import(
    '@qwen-code/serve/fast-path-settings.js'
  );
  preResolveServeFastPathHomeEnvOverrides();
  const { default: yargs } = await import('yargs');
  const parser = yargs([...argv])
    .locale('en')
    .scriptName('qwen')
    .version(await qwenServeHost.getVersion())
    .alias('v', 'version')
    .help()
    .alias('h', 'help')
    .strict()
    .fail((message, error, failed) => {
      if (error) throw error;
      process.stderr.write(`${message}\n`);
      failed.showHelp();
      process.exit(1);
    });
  return parser.wrap(parser.terminalWidth());
}

// node-pty reports a terminal that closed mid-read or mid-resize as an
// uncaught exception; closing a Web Shell terminal must not end the daemon.
export function handleUncaughtException(error: Error): void {
  if (
    /\b(?:read|write) EIO\b|\bread EAGAIN\b|ioctl\(2\) failed, EBADF|Cannot resize a pty that has already exited/.test(
      error?.message,
    )
  ) {
    return;
  }
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exit(1);
}
