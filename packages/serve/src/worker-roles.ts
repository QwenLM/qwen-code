/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A role the daemon or the Managed Agent server starts the CLI in, chosen by
 * argv. Those argv strings are a contract with both callers.
 */
export interface WorkerRole {
  /**
   * Whether the entry point runs the role before any startup of its own. The
   * other roles run after it has removed inherited credentials from the
   * environment and taken its managed version lease.
   */
  readonly skipsStartup: boolean;
  run(): Promise<void>;
}

/**
 * The worker role `argv` (without the executable and the script) names, or
 * undefined for every other invocation. Entry points call this on each start,
 * so a role's module is loaded only when it runs.
 */
export function resolveWorkerRole(
  argv: readonly string[],
): WorkerRole | undefined {
  const [name, ...args] = argv;
  switch (name) {
    case 'managed-runtime-bootstrap': {
      const [mode] = args;
      if (
        args.length > 1 ||
        (mode !== undefined &&
          mode !== '--help' &&
          mode !== '--workspace-file-upload')
      ) {
        return undefined;
      }
      return {
        skipsStartup: true,
        run: async () => {
          const { runManagedRuntimeBootstrap } = await import(
            './managed-runtime-bootstrap.js'
          );
          await runManagedRuntimeBootstrap(
            mode === '--help',
            mode === '--workspace-file-upload',
          );
        },
      };
    }
    case 'managed-runtime-bootstrap-worker': {
      const [directory] = args;
      if (directory === undefined || args.length > 1) return undefined;
      return {
        skipsStartup: true,
        run: async () => {
          const { runManagedRuntimeBootstrapWorker } = await import(
            './managed-runtime-ssh-worker.js'
          );
          await runManagedRuntimeBootstrapWorker(directory);
        },
      };
    }
    case '--workspace-recovery-worker':
      if (args.length > 0) return undefined;
      return {
        skipsStartup: true,
        run: async () => {
          const { runWorkspaceRecoveryWorker } = await import(
            './workspace-recovery-worker.js'
          );
          await runWorkspaceRecoveryWorker();
        },
      };
    case 'managed-runtime-worker':
      return args[0] === 'seed-extension-cache'
        ? {
            skipsStartup: true,
            run: () => runSeedExtensionCache(args.slice(1)),
          }
        : { skipsStartup: false, run: () => runRuntimeWorker(args) };
    case 'agents':
      return args[0] === 'session-send-mcp'
        ? { skipsStartup: false, run: () => runSessionSend(args.slice(1)) }
        : undefined;
    default:
      return undefined;
  }
}

async function runSeedExtensionCache(args: string[]): Promise<void> {
  const { runSeedExtensionCacheCli } = await import(
    './managed-extension-cache-seed.js'
  );
  await runSeedExtensionCacheCli(args);
}

async function runRuntimeWorker(args: string[]): Promise<void> {
  const { parseManagedRuntimeWorkerOptions } = await import(
    './managed-runtime-worker-options.js'
  );
  const options = parseManagedRuntimeWorkerOptions(args);
  if (!options) {
    fail('Managed Runtime worker arguments are invalid.');
    return;
  }
  const { runManagedRuntimeAttestationWorker } = await import(
    './managed-runtime-attestation-worker.js'
  );
  const runtimeOptions =
    options.publicationPort !== undefined || options.passthroughEnv
      ? {
          ...(options.publicationPort === undefined
            ? {}
            : { publicationPort: options.publicationPort }),
          ...(options.passthroughEnv
            ? { passthroughEnv: options.passthroughEnv }
            : {}),
        }
      : undefined;
  if (options.standby) {
    await runManagedRuntimeAttestationWorker(undefined, undefined, {
      standby: true,
      ...runtimeOptions,
    });
  } else {
    await runManagedRuntimeAttestationWorker(
      options.bootPath,
      options.containerPort,
      runtimeOptions,
    );
  }
}

// Nothing on this path may write to stdout (the MCP stream) or read settings:
// Codex starts MCP servers with a minimal environment.
async function runSessionSend(args: string[]): Promise<void> {
  const { readSessionSendMcpUrl } = await import(
    './support/commands/agents/session-send-mcp.js'
  );
  const url = readSessionSendMcpUrl(args);
  if (!url) {
    fail('Usage: qwen agents session-send-mcp --url <endpoint>');
    return;
  }
  const { runSessionSendMcp } = await import(
    './support/commands/agents/session-send-mcp-server.js'
  );
  await runSessionSendMcp(url);
}

function fail(message: string): void {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
