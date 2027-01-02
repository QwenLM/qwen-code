/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isAbsolute } from 'node:path';
import { isLoopbackBind } from '../../loopback-binds.js';
import { serveCommandMetadata } from './serve-command-metadata.js';
import { parseJoinLink } from '../../agent-host-join.js';
import { listExplicitCandidates } from '../../local-control/lan-interfaces.js';
import type { Argv, CommandModule } from 'yargs';
import type { ServeArgs, ServeChannelSelection } from '../../types.js';
import type { RunHandle } from '../../run-qwen-serve.js';
import { normalizeServeChannelSelection } from '../../channel-selection.js';
import {
  buildManagedLocalServeOptionsFromArgv,
  validateManagedLocalFlags,
} from '../../managed-local-frontdoor-options.js';
import {
  resolveServeRateLimitOptions,
  validateServeMaxPendingPromptsPerSession,
  validateServeMcpOptions,
  validateServeStandbyOptions,
} from '../../serve-option-validation.js';
// Type-only imports — no runtime cost. The serve module pulls in express +
// body-parser + qs + the daemon transport stack; static-importing it from
// here would tax every `qwen` invocation (interactive, mcp, channel, etc.)
// with ~50ms of cold ESM resolution. The runtime import is deferred to the
// handler below so it only loads when the user actually runs `qwen serve`.
import { writeStderrLine, writeStdoutLine } from '../utils/stdioHelpers.js';
import {
  DEFAULT_RING_SIZE,
  DEFAULT_RING_MAX_BYTES,
  normalizeMaxRingBytes,
} from '@qwen-code/acp-bridge/eventBus';
import {
  DEFAULT_COMPACTED_REPLAY_MAX_BYTES,
  DEFAULT_MAX_JOURNAL_BYTES,
  DEFAULT_MAX_JOURNAL_EVENTS,
  JOURNAL_GROWTH_HARD_CAP_BYTES,
} from '@qwen-code/acp-bridge/replayWindowLimits';
import { EXTERNAL_TOOL_GUARD_TOKEN_ENV } from '@qwen-code/acp-bridge/externalToolGuard';
import {
  isValidMemoryBudgetMb,
  JOURNAL_GROWTH_POOL_FRACTION,
  MAX_JOURNAL_GROWTH_POOL_MB,
  memoryBudgetRangeError,
  MIN_MEMORY_BUDGET_MB,
} from '@qwen-code/acp-bridge/daemonMemoryBudget';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { MEMORY_PROJECT_SCOPES } from '@qwen-code/qwen-code-core/memory/scopes.js';
import { MCP_BUDGET_WARN_FRACTION } from '@qwen-code/qwen-code-core/tools/mcp-client-manager.js';
import {
  InvalidExecutionSandboxConfigError,
  readOperatorSandboxSettings,
  validateExecutionSandboxSelection,
} from '@qwen-code/settings/config/execution-sandbox-settings.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { HEADLESS_YOLO_NO_SANDBOX_WARNING } from '../utils/headlessSafetyWarnings.js';
import { maybeOpenWebShellBrowser } from '../../web-shell-browser.js';

/**
 * Pause the current async function indefinitely. Used after the daemon
 * listener is up so yargs `parse()` never resolves — if it did, the
 * top-level CLI would fall through to the interactive (TUI) entry point
 * in `llm.tsx`. SIGINT / SIGTERM / SIGHUP in `runQwenServe` is the sole
 * exit route.
 */
function blockForever(): Promise<never> {
  return new Promise<never>(() => {});
}

const DEFAULT_SERVE_HOSTNAME = '127.0.0.1';
const HOSTED_HARNESS_WORK_URL_ENV = 'QWEN_MANAGED_HARNESS_WORK_URL';

export function validateHostedHarnessPullFlags(args: readonly string[]): void {
  const forbidden = new Set([
    '--port',
    '-p',
    '--hostname',
    '--tls-cert',
    '--tls-key',
  ]);
  const match = args.find((arg) => forbidden.has(arg.split('=')[0]!));
  if (match) {
    throw new Error(
      `${match.split('=')[0]} is not supported when ${HOSTED_HARNESS_WORK_URL_ENV} is set; pull-mode Hosted Harness runs without a local HTTP listener.`,
    );
  }
}

export { validateManagedLocalFlags };

export function validateManagedWebFlags(args: readonly string[]): void {
  const supported = new Set([
    '--managed-web-config',
    '--hostname',
    '--port',
    '--allow-origin',
    '--token',
    '--require-auth',
  ]);
  const unsupported = args.find(
    (arg) => arg.startsWith('--') && !supported.has(arg.split('=')[0]!),
  );
  if (unsupported) {
    throw new Error(
      `${unsupported.split('=')[0]} is not supported with --managed-web-config. Only hostname, port, allow-origin and browser authentication options are supported.`,
    );
  }
}

/**
 * Turn Local Control on through the daemon and print the pairing QR.
 *
 * The flag no longer implements Local Control — it calls the same service the
 * Web Shell and the desktop menu item drive. It is a caller now, not a second
 * implementation, which is why `--local-control` composes with `--token` and
 * `--allow-origin`: the LAN listener gets its own credential and origin.
 */
async function startLocalControl(
  handle: RunHandle,
  address: string | undefined,
): Promise<void> {
  await handle.runtimeReady;
  if (!handle.webShellMounted) {
    throw new Error('Local Control requires the Web Shell.');
  }
  const service = handle.getLocalControl();
  if (!service) {
    throw new Error('Local Control is unavailable on this daemon.');
  }
  let status;
  try {
    status = await service.enable(
      // The flag is the operator's explicit opt-in: record the named address
      // as the daemon's standing grant so the HTTP enable route (and the Web
      // Shell card) can re-enable it, while ungranted non-candidate POSTs
      // keep failing with unknown_lan_interface.
      address ? { address, allowExplicitAddress: true } : {},
    );
  } catch (err) {
    // The service reports ambiguity to its caller rather than picking for
    // them; in a terminal the way to answer is a flag, which only this caller
    // knows about. The same holds for the no-candidate and unknown-address
    // failures: their messages are rendered verbatim to browser clients, so
    // the CLI-only remedy hints belong here, not in the shared errors.
    if (
      err instanceof Error &&
      (err as { code?: string }).code === 'ambiguous_lan_interface'
    ) {
      throw new Error(`${err.message}. Pass --local-control-address <ip>.`);
    }
    if (
      err instanceof Error &&
      (err as { code?: string }).code === 'no_lan_interface'
    ) {
      throw new Error(
        `${err.message} If this host's usable address is outside private/link-local space, or sits on a VPN/tunnel interface, name it: --local-control-address <ip>.`,
      );
    }
    if (
      err instanceof Error &&
      (err as { code?: string }).code === 'unknown_lan_interface'
    ) {
      // Enumerate the acceptance space, not the automatic-candidate list:
      // the operator reaches this failure precisely on hosts whose usable
      // address is one listLanCandidates would never offer (#14136).
      const candidates = listExplicitCandidates();
      throw new Error(
        `${err.message}${candidates.length ? ` This host currently has: ${candidates.map((c) => `${c.interfaceName} (${c.address})`).join(', ')}.` : ''}`,
      );
    }
    throw err;
  }
  if (!status.url) {
    throw new Error('Local Control did not return a pairing URL.');
  }
  const { default: qrcode } = (await import('qrcode-terminal')) as {
    default: typeof import('qrcode-terminal');
  };
  qrcode.setErrorLevel('Q');
  writeStdoutLine(
    '\nLocal Control is on. Scan this QR code from the same network:',
  );
  writeStdoutLine(`\n${status.interfaceName}: ${status.url}`);
  qrcode.generate(status.url, { small: true }, (code) => {
    writeStdoutLine(code.trimEnd());
  });
  writeStdoutLine(
    '\nKeep this terminal open. ' +
      (status.sleepInhibited
        ? 'Sleep is inhibited while this session is active. '
        : 'Sleep inhibition is unavailable here, so the host may sleep. ') +
      (status.encrypted
        ? 'Traffic is encrypted.'
        : 'Traffic is unencrypted — use it only on a network you trust.') +
      ' Turn Local Control off from the Web Shell Settings card, or press ' +
      'Ctrl+C to exit the daemon.',
  );
}

function primaryWorkspaceArg(
  workspace: string | string[] | undefined,
): string | undefined {
  return Array.isArray(workspace) ? workspace[0] : workspace;
}

function stripBackupConfigArgs(argv: readonly string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (/^--(?:backup-config|backupConfig)(?:=|$)/.test(arg)) {
      if (!arg.includes('=')) i++;
      continue;
    }
    result.push(arg);
  }
  return result;
}

export const serveCommand: CommandModule<unknown, ServeArgs> = {
  ...serveCommandMetadata.serve,
  builder: (yargs: Argv) =>
    yargs
      .option('port', {
        type: 'number',
        default: 4170,
        description:
          'TCP port to bind (use 0 for an OS-assigned ephemeral port)',
      })
      .option('backup-config', {
        type: 'string',
        requiresArg: true,
        description:
          'Schedule backups to initialized repositories (loopback only). Pass an absolute private JSON file outside workspaces and data roots. Restart manually with this flag to keep scheduling.',
      })
      .option('hostname', {
        type: 'string',
        default: DEFAULT_SERVE_HOSTNAME,
        description:
          'Interface to bind. Loopback (127.0.0.0/8, localhost, ::1, [::1]) is auth-free; anything else requires a token (one is generated and printed when neither --token nor QWEN_SERVER_TOKEN supplies one). A localhost bind that resolves off-loopback never generates, and still refuses when no token source resolved; an empty value is rejected as operator error.',
      })
      .option('profile', {
        choices: ['default', 'hosted-harness'] as const,
        default: 'default' as const,
        description:
          'Deployment profile. hosted-harness enables the private no-tool Managed Session API on loopback.',
      })
      .option('hosted-harness-capability-digest', {
        type: 'string',
        description:
          'SHA-256 capability digest for the private Hosted Harness profile. Falls back to QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST.',
      })
      .option('managed', {
        type: 'boolean',
        default: false,
        description:
          'Start the daemon and Managed Agent with shared WebShell and embedded storage; downloads the server on first use and requires Java 21.',
      })
      .option('team', {
        type: 'boolean',
        description:
          'Preview: local team accounts (requires --managed, implies --managed-only). Loopback only. Use --open-with-auth for initial administrator setup. Members can discover assigned workspaces.',
      })
      .option('managed-only', {
        type: 'boolean',
        default: false,
        description:
          'Run Managed Local mode without starting the legacy Node Local Daemon (requires --managed). Exposes only the lightweight Managed Web gateway, WebShell, and local diagnostics.',
      })
      .option('managed-data-dir', {
        type: 'string',
        requiresArg: true,
        description:
          'Private persistent data directory for --managed. Defaults to <Qwen home>/managed-local, or <Qwen home>/managed-local-team with --team.',
      })
      .option('managed-approval-mode', {
        type: 'string',
        requiresArg: true,
        description:
          'Deployment default approval mode for --managed Hosted Sessions: "default" (default) or "auto-edit". Hosted Workspace Shell disallows "yolo" as the deployment default; select Full Access per session in WebShell.',
      })
      .option('reset-local-storage', {
        type: 'boolean',
        default: false,
        description:
          'Archive embedded local H2 database and workspaces into <dataDir>/backups/archived-reset-<timestamp>-<shortId>/ while keeping state.json, then initialize fresh local storage (requires --managed; incompatible with external MySQL).',
      })
      .option('managed-db-url', {
        type: 'string',
        requiresArg: true,
        description:
          'Optional MySQL JDBC URL for --managed (for example jdbc:mysql://127.0.0.1:3306/qwen_managed_agent). Falls back to QWEN_MANAGED_LOCAL_DB_URL and managed.database.url; when omitted, Managed local uses its embedded H2 database.',
      })
      .option('managed-db-username', {
        type: 'string',
        requiresArg: true,
        description:
          'MySQL username for --managed when a MySQL URL is configured. Falls back to QWEN_MANAGED_LOCAL_DB_USERNAME and managed.database.username.',
      })
      .option('managed-db-password', {
        type: 'string',
        requiresArg: true,
        description:
          'MySQL password for --managed. Prefer QWEN_MANAGED_LOCAL_DB_PASSWORD or --managed-db-password-file, since this option puts the password in the process list.',
      })
      .option('managed-db-password-file', {
        type: 'string',
        requiresArg: true,
        description:
          'Path to an owner-only file containing the MySQL password for --managed. Falls back to QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE and managed.database.passwordFile.',
      })
      .option('managed-web-config', {
        type: 'string',
        requiresArg: true,
        description:
          'Run only the authenticated Managed Web gateway using a JSON file with apiUrl, tenantId, actorId and signingKeyFile. Requires a non-empty independent browser token via QWEN_SERVER_TOKEN or --token.',
      })
      .option('token', {
        type: 'string',
        description:
          'Bearer token required on every request. Falls back to the QWEN_SERVER_TOKEN env var; a non-loopback bind with neither generates an ephemeral token at startup, while loopback keeps the trusted tokenless mode unless --require-auth is set.',
      })
      .option('openai-logging-dir', {
        type: 'string',
        description:
          'Directory of OpenAI API logs managed by daemon background housekeeping. Defaults to model.openAILoggingDir or <workspace>/logs/openai.',
      })
      .option('max-sessions', {
        type: 'number',
        description:
          'Cap on concurrent live sessions. New spawn requests beyond this return 503; ' +
          'attach to existing sessions still works. Set to 0 to disable. ' +
          'Defaults to 128, or to the serve.maxSessions setting (user, system, and ' +
          'system-defaults scopes only); the flag wins when passed.',
      })
      .option('max-total-sessions', {
        type: 'number',
        description:
          'Non-negative integer cap on concurrent live sessions across all ' +
          'workspace runtimes. Set to 0 to disable.',
      })
      .option('load-admission', {
        type: 'boolean',
        default: true,
        description:
          'Refuse new sessions with 503 system_overloaded while host load ' +
          'stays saturated corroborated by daemon event-loop lag, or while ' +
          'event-loop lag alone is severe. Live sessions and the control ' +
          'plane are never gated. Use --no-load-admission to disable.',
      })
      .option('max-pending-prompts-per-session', {
        type: 'number',
        default: 5,
        description:
          'Per-session cap on accepted prompts waiting or running. ' +
          'New prompts beyond this return 503. Set to 0 to disable.',
      })
      .option('workspace', {
        type: 'string',
        array: true,
        requiresArg: true,
        description:
          'Repeatable absolute path to an existing directory. With --managed --managed-only, register or reuse a Managed workspace for each path; omitting this flag does not import the launch directory. ' +
          'Only the legacy daemon (including dual-track) defaults to process.cwd() when omitted and uses the first workspace as primary. ' +
          'Repeat for isolated runtimes. Legacy POST /session requests with a mismatched cwd return 400 workspace_mismatch.',
      })
      .option('scratch-root', {
        type: 'string',
        requiresArg: true,
        description:
          'Absolute private directory for daemon-created scratch workspaces. Defaults to $QWEN_HOME/scratch-workspaces.',
      })
      .option('conversations-dir', {
        type: 'string',
        requiresArg: true,
        description:
          'Absolute working-directory root shared by standalone and Live Conversations. Overrides QWEN_CONVERSATIONS_DIR; defaults to ~/Documents/Qwen Code/Conversations.',
      })
      .option('memory-project-scope', {
        type: 'string',
        choices: MEMORY_PROJECT_SCOPES,
        description:
          'Deprecated compatibility option. Project memory uses the registered workspace path.',
      })
      .option('max-connections', {
        type: 'number',
        default: 256,
        description:
          'Listener-level TCP connection cap (server.maxConnections). Bounds raw ' +
          'sockets — slow/phantom SSE clients get rejected at accept time once full. ' +
          'Set to 0 to disable.',
      })
      .option('max-sse-connections', {
        type: 'number',
        description:
          'Admission cap on concurrent long-lived streams: every SSE surface ' +
          '(session events, agent session-events, generation, artifact-library, ' +
          'hosted-harness events) plus ACP SSE/WebSocket. ' +
          'Defaults to 80% of --max-connections so short requests (/health, static ' +
          'assets) keep listener headroom; streams at the cap get 503 + Retry-After ' +
          'instead of a silent socket close. Pairing listeners (local-control / ' +
          'remote-access) additionally clamp at 80% of their own 64-socket budget. ' +
          'Explicit values floor to at least one ' +
          'stream and clamp to that headroom ceiling. Set to 0 to disable.',
      })
      .option('require-auth', {
        type: 'boolean',
        default: false,
        description:
          'Refuse to start without a bearer token, even on loopback. ' +
          'Hardens the loopback developer default for shared dev hosts / CI ' +
          'runners / multi-tenant workstations where any local user can hit ' +
          '127.0.0.1. Requires --token, QWEN_SERVER_TOKEN, or --open-with-auth ' +
          '(which installs its own generated loopback token); on non-loopback ' +
          'binds the generated ephemeral token also satisfies it, so the ' +
          'no-configured-secret fail-fast is loopback-only. /health also ' +
          'requires Authorization when enabled (no loopback exemption — ' +
          'k8s/Compose probes must pass the bearer too).',
      })
      .option('enable-session-shell', {
        type: 'boolean',
        default: false,
        description:
          'Enable direct POST /session/:id/shell execution. Available with bearer auth or trusted loopback; each call still requires a session-bound client id.',
      })
      .option('tls-cert', {
        type: 'string',
        description:
          'Path to a PEM certificate file. Serve over HTTPS instead of HTTP. ' +
          'Required for secure-context browser APIs (voice input/getUserMedia, ' +
          'WebRTC) when accessed over a LAN IP. Must be used together with ' +
          '--tls-key. Generate a local cert with mkcert.',
      })
      .option('tls-key', {
        type: 'string',
        description:
          'Path to a PEM private key file. Must be used together with --tls-cert.',
      })
      .option('oauth-config', {
        type: 'string',
        description:
          'Path to a JSON config file for built-in remote OAuth login (GitHub / OIDC / DingTalk / WeChat). Overrides QWEN_SERVE_OAUTH_CONFIG and operator serve.oauth settings.',
      })
      .option('experimental-lsp', {
        type: 'boolean',
        default: false,
        description:
          'Forward the experimental LSP opt-in to spawned agent sessions.',
      })
      .option('restore-ask-user-question', {
        type: 'boolean',
        default: false,
        description:
          'On session load/resume, re-hang a trailing unanswered ask_user_question instead of synthesizing a failed tool result.',
      })
      .option('channel', {
        type: 'string',
        array: true,
        description:
          'Experimental: start a daemon-managed channel worker for the named channel. Repeat to select multiple channels, or use --channel all.',
      })
      .option('web', {
        type: 'boolean',
        default: true,
        description:
          'Serve the Web Shell UI at the daemon root path. Use --no-web for an API-only daemon.',
      })
      .option('open', {
        type: 'boolean',
        default: false,
        description:
          'Open the Web Shell in a browser once the daemon is listening. With a token configured, the launch URL (token included) is handed to the browser launcher and is visible in the process list, so prefer opening the URL manually on multi-user hosts. No-op with --no-web, when the UI assets are absent, or in headless/CI/SSH environments.',
      })
      .option('open-with-auth', {
        type: 'boolean',
        default: false,
        description:
          'Open the Web Shell with bearer authentication on loopback. Reuse --token or QWEN_SERVER_TOKEN, or generate a temporary 256-bit token and deliver it in the URL fragment. In headless environments, print the fragment URL for manual opening unless --team is set.',
      })
      .option('token-qr', {
        type: 'boolean',
        description:
          'Print the token-bearing QR even when stdout is captured (not an interactive terminal) and the bearer is an operator-supplied (stable) token, which is withheld by default to keep stable credentials out of collected logs. Enable only when the log pipeline is as trusted as the daemon host. Can also be set via the serve.tokenQr setting (user, system, and system-defaults scopes only); the flag wins when passed. --no-token-qr suppresses the startup quickstart token QR for that run on every quickstart path — interactive terminal and generated token included. It does not govern the Local Control pairing QR, which --local-control prints by design.',
      })
      .option('local-control', {
        type: 'boolean',
        default: false,
        description:
          'Share the Web Shell on the local IPv4 network with its own revocable pairing token, terminal QR code, and best-effort sleep inhibition. Ctrl+C turns it off by ending the whole daemon; the Web Shell Settings card turns it off while the daemon keeps running.',
      })
      .option('local-control-address', {
        type: 'string',
        description:
          'Which local IPv4 address to share when the host is on more than one network. Only needed if --local-control reports an ambiguous choice. Naming an address outside RFC 1918/3927 space, or one on a VPN/tunnel interface (e.g. phone and laptop on the same corporate VPN), is accepted as an explicit opt-in; out-of-private-space picks are logged with a warning.',
      })
      .option('join', {
        type: 'string',
        description:
          'Join another Qwen Code as a runtime, with the one-line link it shows under Agent → Runtime → Add runtime.',
      })
      .option('agent-host-server', {
        type: 'string',
        description:
          'Register this daemon as an Agent Host with a primary Qwen daemon.',
      })
      .option('agent-host-workspace-id', {
        type: 'string',
        description:
          'Control-plane workspace id printed by the primary daemon.',
      })
      .option('agent-host-name', {
        type: 'string',
        description: 'Display name advertised for this Agent Host.',
      })
      .option('agent-host-allow-http', {
        type: 'boolean',
        default: false,
        description:
          'Allow unencrypted Agent Host HTTP connections outside loopback (trusted demo networks only).',
      })
      .check((argv) => {
        const file = argv['backup-config'];
        if (
          file !== undefined &&
          (typeof file !== 'string' ||
            !isAbsolute(file) ||
            !isLoopbackBind(argv.hostname) ||
            argv.profile !== 'default' ||
            argv['managed-only'] ||
            argv['managed-web-config'] !== undefined ||
            argv['local-control'] ||
            argv['agent-host-server'] ||
            argv['experimental-managed-runtime-worker'] ||
            argv['experimental-managed-runtime-url'] !== undefined ||
            argv['join'])
        ) {
          throw new Error(
            '--backup-config requires one absolute file and a local loopback daemon.',
          );
        }
        if (Array.isArray(argv['conversations-dir'])) {
          throw new Error('pass --conversations-dir once.');
        }
        if (Array.isArray(argv['scratch-root'])) {
          throw new Error('pass --scratch-root once.');
        }
        normalizeMaxRingBytes(
          argv['event-ring-max-bytes'] as number | undefined,
        );
        if (argv['local-control'] === true && argv['web'] === false) {
          throw new Error('Local Control requires the Web Shell.');
        }
        // Preserve the documented deployment boundary: Local Control adds its
        // pairing-scoped LAN listener only to a loopback primary daemon.
        if (
          argv['local-control'] === true &&
          argv.hostname !== DEFAULT_SERVE_HOSTNAME
        ) {
          throw new Error(
            `Local Control requires --hostname ${DEFAULT_SERVE_HOSTNAME}.`,
          );
        }
        if (
          argv['local-control'] !== true &&
          argv['local-control-address'] !== undefined
        ) {
          throw new Error('--local-control-address requires --local-control.');
        }
        if (argv['local-control-address'] === '') {
          throw new Error('--local-control-address must not be empty.');
        }
        if (
          Boolean(argv['agent-host-server']) !==
          Boolean(argv['agent-host-workspace-id'])
        ) {
          throw new Error(
            '--agent-host-server and --agent-host-workspace-id must be used together.',
          );
        }
        if (argv['agent-host-name'] === '') {
          throw new Error('--agent-host-name must not be empty.');
        }
        if (argv['join'] !== undefined) {
          if (argv['agent-host-server'] || argv['agent-host-workspace-id']) {
            throw new Error(
              '--join already names the coordinator and workspace; drop --agent-host-server and --agent-host-workspace-id.',
            );
          }
          parseJoinLink(argv['join']);
        }
        return true;
      })
      .option('event-ring-size', {
        type: 'number',
        // Single source of truth — `DEFAULT_RING_SIZE` is also what
        // the bridge falls back to when the
        // option is undefined. Importing here keeps a future bump in
        // one place rather than drifting between CLI and bus.
        default: DEFAULT_RING_SIZE,
        description:
          'Per-session SSE replay ring depth. Sets the ' +
          'replay backlog available to `GET /session/:id/events` reconnects ' +
          'that send a `Last-Event-ID: N` header. Larger = more reconnect ' +
          'headroom at the cost of a few hundred KB extra RAM per session. ' +
          'Must be a positive finite integer.',
      })
      .option('event-ring-max-bytes', {
        type: 'number',
        nargs: 1,
        default: DEFAULT_RING_MAX_BYTES,
        description:
          'Per-session retained SSE replay ring byte cap, including the latest full commands snapshot. Must be a positive safe integer up to 256 MiB; no unlimited sentinel.',
      })
      .option('compacted-replay-max-bytes', {
        type: 'number',
        default: DEFAULT_COMPACTED_REPLAY_MAX_BYTES,
        description:
          'Per-session in-memory compacted replay snapshot byte cap for ' +
          '`POST /session/:id/load` late attaches. Larger = more recent ' +
          'history in load snapshots at higher heap cost. Must be a positive ' +
          'safe integer no larger than 256 MiB.',
      })
      .option('max-journal-events', {
        type: 'number',
        nargs: 1,
        description:
          'Per-session baseline cap on replay entries retained in the ' +
          'in-flight live journal (current unfinished turn). Compatible ' +
          'text/thought chunks share bounded entries. When exceeded, the ' +
          'daemon first tries adaptive growth (see --max-journal-bytes); ' +
          'without granted headroom the oldest entries are dropped. Pinning ' +
          'this flag (or --max-journal-bytes) disables adaptive growth. ' +
          'Defaults to ' +
          DEFAULT_MAX_JOURNAL_EVENTS +
          ' when unset. Must be a positive safe integer.',
      })
      .option('max-journal-bytes', {
        type: 'number',
        nargs: 1,
        description:
          'Per-session baseline source-event byte cap on the in-flight live ' +
          'journal. When a turn outgrows it, adaptive growth raises the ' +
          "session's caps (per-session hard cap " +
          JOURNAL_GROWTH_HARD_CAP_BYTES / (1024 * 1024) +
          ' MiB) within a growth ' +
          'pool derived from the daemon memory budget (see ' +
          '--memory-budget-mb); without granted headroom the oldest entries ' +
          'are dropped whole (at least one is always kept), so the retained ' +
          'tail can be much smaller than the cap. Pinning this flag (or ' +
          '--max-journal-events) disables adaptive growth. Defaults to ' +
          DEFAULT_MAX_JOURNAL_BYTES +
          ' bytes when unset. Must be a positive safe integer.',
      })
      .option('http-bridge', {
        type: 'boolean',
        default: true,
        description:
          'HTTP bridge mode: attempt to preheat the primary `qwen --acp` child; ' +
          'trusted secondaries start one on demand. Stage 2 native in-process mode is ' +
          'not yet implemented; this flag will become opt-in then.',
      })
      .option('memory-budget-mb', {
        type: 'number',
        description:
          'Total memory budget in MB for the daemon process tree. When unset, ' +
          'derived as 50% of cgroup-constrained ' +
          'or host memory, and capped at the resolved available memory either ' +
          'way. In `admit` and `enforce` modes it determines managed ACP ' +
          'child capacity; `enforce` also applies the modeled per-child ' +
          'old-space ceiling. It also sizes one ' +
          'daemon-wide pool of ' +
          JOURNAL_GROWTH_POOL_FRACTION * 100 +
          '% of the effective budget (capped at ' +
          MAX_JOURNAL_GROWTH_POOL_MB +
          ' MB; 0, growth disabled, when the effective budget falls below ' +
          'the ' +
          MIN_MEMORY_BUDGET_MB +
          ' MB minimum; see --max-journal-bytes). Reported under ' +
          '`limits.memory` in daemon status, alongside a modeled per-child ' +
          'partition under `limits.memory.childHeap`. Must be an integer in ' +
          '[1024, 1048576].',
      })
      .option('memory-pressure-mode', {
        choices: ['off', 'observe'] as const,
        default: 'observe' as const,
        description:
          'Whether the daemon derives a memory-pressure level from its own ' +
          'RSS and V8 heap. `observe` (default) reports the level in daemon ' +
          'status, raises a status issue when it leaves normal, and at ' +
          'hard/critical pressure releases eligible detached-retention ' +
          'entries through the conditional-close guard (attached sessions ' +
          'and reported background work remain protected; there is no ' +
          'general heap reduction). `off` still reports the underlying ' +
          'figures but suppresses both the issue and targeted detached-' +
          'retention reclamation, leaving the overall status rollup ' +
          'unchanged.',
      })
      .option('child-heap-mode', {
        choices: ['off', 'observe', 'admit', 'enforce'] as const,
        default: 'observe' as const,
        description:
          'Whether the daemon models a per-child heap partition of the ' +
          'memory budget. `observe` (default) reports the partition it would ' +
          'apply — `limits.memory.childHeap.perChildCeilingMb` and ' +
          '`maxConcurrentChildren` — and counts spawns that would have ' +
          'exceeded it. Nothing is applied: no child is sized from the ' +
          'budget and no spawn is refused. `off` models nothing. Note a ' +
          'refusal count of 0 does NOT mean the partition would be safe to ' +
          'apply; children still run on the much larger host-derived ' +
          'ceiling, so a workload needing more old space than the modeled ' +
          'ceiling looks healthy here. `admit` rejects starts past the modeled ' +
          'process limit but keeps the existing child heap arguments. ' +
          'Experimental `enforce` also applies the fixed modeled old-space ' +
          'ceiling to each managed child; it does not cap total process RSS.',
      })
      .option('mcp-client-budget', {
        type: 'number',
        description:
          'Cap on live MCP clients spawned inside the ACP child for the bound ' +
          'workspace. Positive integer. Combine with ' +
          '--mcp-budget-mode to control behavior at the cap. When unset, ' +
          'mode defaults to off (no accounting-driven enforcement, but ' +
          'GET /workspace/mcp still reports `clientCount`). Distinct from ' +
          'claude-code MCP_SERVER_CONNECTION_BATCH_SIZE which gates startup ' +
          'concurrency, not the total client count.',
      })
      .option('mcp-budget-mode', {
        choices: ['enforce', 'warn', 'off'] as const,
        description:
          'How --mcp-client-budget is enforced. ' +
          '`warn` (default when budget set): no refusal, snapshot surfaces ' +
          'warning at >=75% of budget. `enforce`: connects past the cap are ' +
          'refused (`disabledReason: "budget"`, deterministic by mcpServers ' +
          'declaration order). `off`: pure observability. Boot rejects ' +
          '`enforce` without a budget.',
      })
      .option('allow-origin', {
        type: 'string',
        array: true,
        description:
          'Cross-origin allowlist for browser clients. Accepts `*`, a canonical origin, or a loopback port wildcard like `http://127.0.0.1:*` (requires a bearer token).',
      })
      .option('allow-private-auth-base-url', {
        type: 'boolean',
        default: false,
        description:
          'Allow /workspace/auth/provider to install localhost/private-network baseUrl values. ' +
          'Use only for local development with trusted clients.',
      })
      .option('strict-verifier', {
        type: 'string',
        description:
          'Absolute path to a trusted local Strict PR verifier executable outside the checkout.',
      })
      .option('prompt-deadline-ms', {
        type: 'number',
        description:
          'Server-side wallclock cap on POST /session/:id/prompt (ms). ' +
          'Falls back to QWEN_SERVE_PROMPT_DEADLINE_MS. Positive integer.',
      })
      .option('experimental-paired-engines', {
        type: 'boolean',
        default: false,
        description:
          'Experimental: build workspace runtimes, other than the private ' +
          'Conversations one, with paired Legacy and Managed engines. No ' +
          'Managed engine is available yet, so sessions run on Legacy with a ' +
          'durable owner.',
      })
      .option('experimental-managed-agents', {
        type: 'boolean',
        default: false,
        description:
          'Reserved experimental mode; not implemented and rejects startup.',
      })
      .option('experimental-managed-runtime-worker', {
        type: 'boolean',
        default: false,
        description:
          'Reserved experimental mode; not implemented and rejects startup.',
      })
      .option('experimental-managed-runtime-auto-local', {
        type: 'boolean',
        default: false,
        description:
          'Reserved experimental mode; not implemented and rejects startup.',
      })
      .option('experimental-managed-runtime-url', {
        type: 'string',
        requiresArg: true,
        description:
          'Reserved experimental Runtime URL; not implemented and rejects startup.',
      })
      .option('experimental-managed-runtime-token', {
        type: 'string',
        requiresArg: true,
        description:
          'Reserved experimental Runtime credential; not implemented and rejects startup.',
      })
      .option('managed-runtime-broker-url', {
        type: 'string',
        requiresArg: true,
        description:
          'Private Broker URL for --profile hosted-harness; required together with token for Workspace tool turns. Falls back to QWEN_MANAGED_RUNTIME_BROKER_URL.',
      })
      .option('managed-runtime-broker-token', {
        type: 'string',
        requiresArg: true,
        description:
          'Private Broker credential for --profile hosted-harness; required together with URL for Workspace tool turns. Falls back to QWEN_MANAGED_RUNTIME_BROKER_TOKEN; prefer the variable, since this option puts the credential in the process list.',
      })
      .option('managed-runtime-broker-require-tls', {
        type: 'string',
        choices: ['true', 'false'] as const,
        default: 'true' as const,
        requiresArg: true,
        description:
          'Require HTTPS for a non-loopback Hosted Harness Broker URL. Set to false to allow HTTP on a trusted network.',
      })
      .option('writer-idle-timeout-ms', {
        type: 'number',
        description:
          'Per-SSE-connection writer stall budget (ms): evict a stream whose ' +
          'write is stuck waiting for drain (consumer stopped reading) longer ' +
          'than this. Default 60000 when unset; healthy idle streams are never ' +
          'evicted. Falls back to QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS. Positive integer.',
      })
      .option('channel-idle-timeout-ms', {
        type: 'number',
        description:
          'Compatibility auto-reap delay for an idle workspace ACP child. ' +
          '0 or unset = reap after work drains; keepalive windows may extend it (default).',
      })
      .option('idle-acp-reclaim-after-ms', {
        type: 'number',
        description:
          'Minimum idle time (ms) of a zero-session ACP child before the ' +
          'periodic idle sweep reclaims it. 0 = disabled. Default: 300000 ' +
          '(5 min); an explicit positive channel-idle-timeout-ms raises the ' +
          'threshold, and hard/critical tree memory pressure lowers it to 0.',
      })
      .option('initialize-timeout-ms', {
        type: 'number',
        description:
          'ACP child request timeout, including the initialize handshake (ms). ' +
          'Default: 10000 (10 s).',
      })
      .option('session-restore-timeout-ms', {
        type: 'number',
        description:
          'ACP session load/resume timeout (ms). Default: 60000. An explicit ' +
          '--initialize-timeout-ms can raise (but never lower) this default.',
      })
      .option('session-reap-interval-ms', {
        type: 'number',
        description:
          'Session reaper scan interval (ms). 0 = disabled. Default: 60000.',
      })
      .option('session-idle-timeout-ms', {
        type: 'number',
        description:
          'Idle timeout before a disconnected session is reaped (ms). ' +
          '0 = disabled. Default: 1800000 (30 min).',
      })
      .option('session-prompt-settled-close-grace-ms', {
        type: 'number',
        description:
          'Grace period after a prompt settles or the last client detaches ' +
          'before an otherwise-idle session may be auto-closed (ms). Clients ' +
          'use this window to reconnect without triggering a session rebuild, ' +
          'unless released early by hard/critical memory pressure, ' +
          'maxSessions admission eviction, worktree reset, condemned-channel ' +
          'drain, or explicit teardown. 0 = disabled (immediate close). ' +
          'Default: 300000.',
      })
      .option('max-sessions-per-child', {
        type: 'number',
        description:
          'Maximum live sessions per ACP child process before sharding ' +
          'to an additional child for the same workspace. ' +
          '0 = disabled (single child per workspace). Default: 8.',
      })
      .option('permission-response-timeout-ms', {
        type: 'number',
        description:
          'Wall-clock timeout for a human permission / ask_user_question ' +
          'response in daemon (ACP) mode (ms). ' +
          '0 or unset = disabled (wait indefinitely). Default: 0.',
      })
      .option('external-tool-guard-mode', {
        choices: ['off', 'required'] as const,
        default: 'off' as const,
        description:
          'Managed ACP pre-execution policy mode. Default off preserves current CLI and daemon behavior. Required fails startup unless a compatible loopback provider is available.',
      })
      .option('external-tool-guard-endpoint', {
        type: 'string',
        description:
          'Origin-only loopback HTTP(S) endpoint for required external tool guarding, for example http://127.0.0.1:8787.',
      })
      .option('external-tool-guard-timeout-ms', {
        type: 'number',
        description:
          'Per-handshake/prepare external tool guard timeout in milliseconds. Default: 3000.',
      })
      .option('rate-limit', {
        type: 'boolean',
        description:
          'Enable per-tier HTTP rate limiting. Tiers: prompt (10/min), ' +
          'mutation (30/min), read (120/min). Health, heartbeat, SSE, ' +
          'and /acp are exempt.',
      })
      .option('rate-limit-prompt', {
        type: 'number',
        description:
          'Max prompt requests per window per client (default 10). ' +
          'Requires --rate-limit.',
      })
      .option('rate-limit-mutation', {
        type: 'number',
        description:
          'Max mutation requests per window per client (default 30). ' +
          'Requires --rate-limit.',
      })
      .option('rate-limit-read', {
        type: 'number',
        description:
          'Max read requests per window per client (default 120). ' +
          'Requires --rate-limit.',
      })
      .option('rate-limit-window-ms', {
        type: 'number',
        description:
          'Rate limit window duration in ms (default 60000). ' +
          'Requires --rate-limit.',
      })
      .option('standby-only', {
        type: 'boolean',
        default: false,
        description:
          'Start in tenantless single-slot standby mode: pre-warm one unbound ' +
          'ACP child immediately without eager primary preheat, emit object ' +
          'feature flags on GET /capabilities, and accept one-way workspace ' +
          'binding via POST /qwen/control/standby/bind.',
      })
      .option('standby-pool-size', {
        type: 'number',
        description:
          'Number of pre-warmed standby ACP children to maintain (currently supports only 1).',
      })
      .option('standby-replenish', {
        type: 'string',
        choices: ['idle', 'always', 'never'] as const,
        description:
          'Standby ACP replenishment policy after a child is claimed: ' +
          '"idle" (replenish only when no bound child is live), "always", or "never".',
      }) as unknown as Argv<ServeArgs>,
  handler: async (argv) => {
    if (argv.team && !argv.managed) {
      writeStderrLine('qwen serve: --team requires --managed.');
      process.exit(1);
    }
    const backupConfigFile = argv['backup-config'];
    const launchDeps = {
      updateRestartArgv: stripBackupConfigArgs(process.argv.slice(2)),
      ...(backupConfigFile !== undefined ? { backupConfigFile } : {}),
    };
    if (
      (argv['managed-web-config'] !== undefined || argv.managed) &&
      validateExecutionSandboxSelection(readOperatorSandboxSettings())
    ) {
      throw new InvalidExecutionSandboxConfigError(
        'tools.executionSandbox does not support qwen serve with --managed or --managed-web-config.',
      );
    }
    if (argv['managed-web-config'] !== undefined) {
      try {
        const serveIndex = process.argv.indexOf('serve');
        if (serveIndex >= 0)
          validateManagedWebFlags(process.argv.slice(serveIndex + 1));
        if (
          argv.managed ||
          argv['managed-only'] ||
          argv['reset-local-storage'] ||
          argv.profile !== 'default' ||
          !argv.web ||
          argv.workspace !== undefined ||
          argv['scratch-root'] !== undefined ||
          argv['conversations-dir'] !== undefined
        ) {
          throw new Error(
            '--managed-web-config cannot be combined with daemon execution or Managed local mode.',
          );
        }
        const { runManagedWebServe } = await import(
          '../../managed-web-serve.js'
        );
        const handle = await runManagedWebServe({
          configFile: argv['managed-web-config'],
          hostname: argv.hostname,
          port: argv.port,
          token: argv.token,
          allowOrigins: argv['allow-origin'],
        });
        writeStdoutLine(`Managed WebShell: ${handle.url}`);
        process.exit(await handle.finished);
      } catch (error) {
        writeStderrLine(
          `qwen serve: ${error instanceof Error ? error.message : String(error)}`,
        );
        process.exit(1);
      }
    }
    if (argv.managed) {
      try {
        const serveIndex = process.argv.indexOf('serve');
        if (serveIndex >= 0)
          validateManagedLocalFlags(process.argv.slice(serveIndex + 1));
        const managedOptions = buildManagedLocalServeOptionsFromArgv(
          argv,
          process.env,
        );
        if (argv['managed-db-password'] !== undefined) {
          writeStderrLine(
            'qwen serve: --managed-db-password is visible in the process ' +
              'command line; prefer the QWEN_MANAGED_LOCAL_DB_PASSWORD env var ' +
              'or --managed-db-password-file.',
          );
        }
        if (argv.token) {
          writeStderrLine(
            'qwen serve: --token is visible in the process command line; ' +
              'prefer the QWEN_SERVER_TOKEN env var for any non-trivial ' +
              'deployment.',
          );
        }
        const { runManagedLocalServe } = await import(
          '../../managed-local-serve.js'
        );
        const handle = await runManagedLocalServe(managedOptions, launchDeps);
        await maybeOpenWebShellBrowser(
          { ...handle, sensitiveUrl: managedOptions.team },
          argv.open || argv['open-with-auth'],
          argv['open-with-auth'],
        );
        process.exit(await handle.finished);
      } catch (error) {
        writeStderrLine(
          `qwen serve: ${error instanceof Error ? error.message : String(error)}`,
        );
        process.exit(1);
      }
    }
    if (argv['managed-only']) {
      writeStderrLine('qwen serve: --managed-only requires --managed.');
      process.exit(1);
    }
    if (argv['managed-data-dir'] !== undefined) {
      writeStderrLine('qwen serve: --managed-data-dir requires --managed.');
      process.exit(1);
    }
    if (argv['managed-approval-mode'] !== undefined) {
      writeStderrLine(
        'qwen serve: --managed-approval-mode requires --managed.',
      );
      process.exit(1);
    }
    if (argv['reset-local-storage']) {
      writeStderrLine('qwen serve: --reset-local-storage requires --managed.');
      process.exit(1);
    }
    for (const dbFlag of [
      'managed-db-url',
      'managed-db-username',
      'managed-db-password',
      'managed-db-password-file',
    ] as const) {
      if (argv[dbFlag] !== undefined) {
        writeStderrLine(`qwen serve: --${dbFlag} requires --managed.`);
        process.exit(1);
      }
    }
    if (
      argv.profile === 'hosted-harness' &&
      process.env[HOSTED_HARNESS_WORK_URL_ENV] !== undefined
    ) {
      try {
        const serveIndex = process.argv.indexOf('serve');
        if (serveIndex >= 0) {
          validateHostedHarnessPullFlags(process.argv.slice(serveIndex + 1));
        }
      } catch (error) {
        writeStderrLine(
          `qwen serve: ${error instanceof Error ? error.message : String(error)}`,
        );
        process.exit(1);
      }
    }
    const managedRuntimeBrokerUrl =
      argv['managed-runtime-broker-url'] ??
      process.env['QWEN_MANAGED_RUNTIME_BROKER_URL'];
    const managedRuntimeBrokerToken =
      argv['managed-runtime-broker-token'] ??
      process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'];
    delete process.env['QWEN_MANAGED_RUNTIME_BROKER_URL'];
    delete process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'];
    const agentHostEnrollmentToken =
      process.env['QWEN_AGENT_HOST_ENROLLMENT_TOKEN']?.trim();
    delete process.env['QWEN_AGENT_HOST_ENROLLMENT_TOKEN'];
    if (!argv['http-bridge']) {
      writeStderrLine(
        'qwen serve: --no-http-bridge (native mode) is not yet implemented; ' +
          'falling back to http-bridge.',
      );
    }
    if (argv.token) {
      // `--token` is visible to any local user via `/proc/<pid>/cmdline`
      // (Linux default; only suppressed under `hidepid=2`). Steer
      // operators toward the env-var path which uses
      // `/proc/<pid>/environ` (owner-only).
      writeStderrLine(
        'qwen serve: --token is visible in the process command line; ' +
          'prefer the QWEN_SERVER_TOKEN env var for any non-trivial ' +
          'deployment.',
      );
    }
    if (argv['managed-runtime-broker-token'] !== undefined) {
      // Same exposure for the Broker credential the Harness holds.
      writeStderrLine(
        'qwen serve: --managed-runtime-broker-token is visible in the ' +
          'process command line; prefer the ' +
          'QWEN_MANAGED_RUNTIME_BROKER_TOKEN env var.',
      );
    }
    let channelSelection: ServeChannelSelection | undefined;
    try {
      channelSelection = normalizeServeChannelSelection(argv.channel);
    } catch (err) {
      writeStderrLine(
        `qwen serve: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
    // Validate budget + mode combination at boot, before we
    // lazy-load the serve module. Yargs already constrains `choices`
    // for mcp-budget-mode, so we only have to police the budget value
    // and the `enforce` ⇒ budget invariant.
    const mcpClientBudget = argv['mcp-client-budget'];
    const mcpBudgetMode = argv['mcp-budget-mode'];
    try {
      validateServeMcpOptions(mcpClientBudget, mcpBudgetMode);
    } catch (err) {
      writeStderrLine(
        `qwen serve: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
    const resolvedMcpMode: 'enforce' | 'warn' | 'off' =
      mcpBudgetMode ?? (mcpClientBudget !== undefined ? 'warn' : 'off');
    const memoryBudgetMb = argv['memory-budget-mb'];
    if (
      memoryBudgetMb !== undefined &&
      !isValidMemoryBudgetMb(memoryBudgetMb)
    ) {
      writeStderrLine(memoryBudgetRangeError());
      process.exit(1);
    }
    const maxPendingPromptsPerSession = argv['max-pending-prompts-per-session'];
    try {
      validateServeMaxPendingPromptsPerSession(maxPendingPromptsPerSession);
      validateServeStandbyOptions(
        argv['standby-pool-size'],
        argv['standby-replenish'],
      );
    } catch (err) {
      writeStderrLine(
        `qwen serve: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
    if (mcpClientBudget !== undefined) {
      // Mirror the `--require-auth` breadcrumb: surface the active
      // policy in stderr (journald / docker logs) so operators don't
      // have to parse /capabilities or /workspace/mcp to confirm it.
      writeStderrLine(
        `qwen serve: --mcp-client-budget=${mcpClientBudget} mode=${resolvedMcpMode}` +
          (resolvedMcpMode === 'enforce'
            ? ' (servers past the cap will be refused at discovery)'
            : resolvedMcpMode === 'warn'
              ? ` (warnings at >=${Math.ceil(mcpClientBudget * MCP_BUDGET_WARN_FRACTION)}, no refusal)`
              : ''),
      );
    }

    // Emit the headless-YOLO safety warning at daemon startup if
    // settings.json statically configures yolo + no sandbox. We can't
    // use `getHeadlessYoloSafetyWarning(config)` here because the daemon
    // hasn't constructed a `Config` yet — sessions get their own — so
    // we re-derive the predicate from the same settings.json the
    // sessions will load. Per-session override (the ACP client flipping
    // approval mode mid-session) is out of scope here; this warns about
    // a deployment that's wide-open at boot. Suppress with
    // QWEN_CODE_SUPPRESS_YOLO_WARNING=1.
    try {
      const loaded = loadSettings(
        primaryWorkspaceArg(argv.workspace) ?? process.cwd(),
        { preserveInvalidWorkspaceSettings: true },
      );
      const merged = loaded.merged;
      const approvalMode = merged.tools?.approvalMode;
      const sandbox = merged.tools?.sandbox;
      const executionSandbox = merged.tools?.executionSandbox;
      const sandboxEnv = process.env['SANDBOX'];
      const suppress = process.env['QWEN_CODE_SUPPRESS_YOLO_WARNING'];
      const suppressed = suppress === '1' || suppress === 'true';
      if (
        approvalMode === ApprovalMode.YOLO &&
        !sandbox &&
        !executionSandbox &&
        !sandboxEnv &&
        !suppressed
      ) {
        writeStderrLine(HEADLESS_YOLO_NO_SANDBOX_WARNING);
      }
    } catch {
      // Settings load can fail (corrupt JSON, etc.); don't block
      // daemon startup just to emit a warning — the existing settings
      // path will report the same error to the user via Session.
    }

    // Rate limit resolution: --rate-limit / --no-rate-limit override env var.
    // With no default, argv['rate-limit'] is undefined when neither flag is passed.
    let rateLimit: boolean;
    let rateLimitPrompt: number | undefined;
    let rateLimitMutation: number | undefined;
    let rateLimitRead: number | undefined;
    let rateLimitWindowMs: number | undefined;
    try {
      const resolvedRateLimit = resolveServeRateLimitOptions({
        rateLimit: argv['rate-limit'],
        rateLimitPrompt: argv['rate-limit-prompt'],
        rateLimitMutation: argv['rate-limit-mutation'],
        rateLimitRead: argv['rate-limit-read'],
        rateLimitWindowMs: argv['rate-limit-window-ms'],
        env: process.env,
      });
      rateLimit = resolvedRateLimit.rateLimit;
      rateLimitPrompt = resolvedRateLimit.rateLimitPrompt;
      rateLimitMutation = resolvedRateLimit.rateLimitMutation;
      rateLimitRead = resolvedRateLimit.rateLimitRead;
      rateLimitWindowMs = resolvedRateLimit.rateLimitWindowMs;
    } catch (err) {
      writeStderrLine(
        `qwen serve: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }

    const externalToolGuardToken =
      process.env[EXTERNAL_TOOL_GUARD_TOKEN_ENV] ?? '';
    delete process.env[EXTERNAL_TOOL_GUARD_TOKEN_ENV];
    const openWithAuth = argv['open-with-auth'];
    const open = argv.open || openWithAuth;

    const rawOpenAILoggingDir = argv['openai-logging-dir'];
    const lastOpenAILoggingDir = Array.isArray(rawOpenAILoggingDir)
      ? rawOpenAILoggingDir.at(-1)
      : rawOpenAILoggingDir;

    // Lazy-load the slim serve runner so the yargs fallback path does not pull
    // the public serve barrel, which also exports REST/ACP runtime modules.
    const { runQwenServe } = await import('../../run-qwen-serve.js');
    try {
      const serveOptions = {
        port: argv.port,
        hostname: argv.hostname,
        profile: argv.profile,
        managedRuntimeBrokerRequireTls:
          argv['managed-runtime-broker-require-tls'] !== 'false',
        token: argv.token,
        openaiLoggingDir:
          typeof lastOpenAILoggingDir === 'string' &&
          lastOpenAILoggingDir.length > 0
            ? lastOpenAILoggingDir
            : undefined,
        mode: 'http-bridge',
        maxSessions: argv['max-sessions'],
        ...(argv['max-total-sessions'] !== undefined
          ? { maxTotalSessions: argv['max-total-sessions'] }
          : {}),
        loadAdmission: argv['load-admission'],
        maxPendingPromptsPerSession,
        maxConnections: argv['max-connections'],
        ...(argv['max-sse-connections'] !== undefined
          ? { maxSseConnections: argv['max-sse-connections'] }
          : {}),
        eventRingSize: argv['event-ring-size'],
        eventRingMaxBytes: argv['event-ring-max-bytes'],
        compactedReplayMaxBytes: argv['compacted-replay-max-bytes'],
        ...(argv['max-journal-events'] !== undefined
          ? { maxJournalEvents: argv['max-journal-events'] }
          : {}),
        ...(argv['max-journal-bytes'] !== undefined
          ? { maxJournalBytes: argv['max-journal-bytes'] }
          : {}),
        workspace: argv.workspace,
        ...(argv['scratch-root'] !== undefined
          ? { scratchRoot: argv['scratch-root'] }
          : {}),
        ...(argv['conversations-dir'] !== undefined
          ? { conversationsDir: argv['conversations-dir'] }
          : {}),
        ...(argv['memory-project-scope'] !== undefined
          ? { memoryProjectScope: argv['memory-project-scope'] }
          : {}),
        requireAuth: argv['require-auth'],
        enableSessionShell: argv['enable-session-shell'],
        serveWebShell: argv.web,
        ...(argv['token-qr'] !== undefined
          ? { tokenQr: argv['token-qr'] }
          : {}),
        ...(argv['tls-cert'] !== undefined
          ? { tlsCert: argv['tls-cert'] }
          : {}),
        ...(argv['tls-key'] !== undefined ? { tlsKey: argv['tls-key'] } : {}),
        ...(argv['oauth-config'] !== undefined
          ? { oauthConfig: argv['oauth-config'] }
          : {}),
        allowPrivateAuthBaseUrl: argv['allow-private-auth-base-url'],
        mcpClientBudget,
        mcpBudgetMode: resolvedMcpMode,
        ...(memoryBudgetMb !== undefined ? { memoryBudgetMb } : {}),
        memoryPressureMode: argv['memory-pressure-mode'],
        childHeapMode: argv['child-heap-mode'],
        // No Local Control special case: the service registers and removes the
        // LAN origin itself while a session is live.
        ...(argv['allow-origin'] && argv['allow-origin'].length > 0
          ? { allowOrigins: argv['allow-origin'] }
          : {}),
        ...(argv['strict-verifier']
          ? { strictVerifier: argv['strict-verifier'] }
          : {}),
        ...(argv['prompt-deadline-ms'] !== undefined
          ? { promptDeadlineMs: argv['prompt-deadline-ms'] }
          : {}),
        ...(argv['experimental-paired-engines']
          ? { experimentalPairedEngines: true }
          : {}),
        ...(argv['experimental-managed-agents']
          ? { experimentalManagedAgents: true }
          : {}),
        ...(argv['experimental-managed-runtime-auto-local']
          ? { experimentalManagedRuntimeAutoLocal: true }
          : {}),
        ...(argv['experimental-managed-runtime-worker']
          ? { experimentalManagedRuntimeWorker: true }
          : {}),
        ...(argv['experimental-managed-runtime-url'] !== undefined
          ? {
              experimentalManagedRuntimeUrl:
                argv['experimental-managed-runtime-url'],
            }
          : {}),
        ...(argv['experimental-managed-runtime-token'] !== undefined
          ? {
              experimentalManagedRuntimeToken:
                argv['experimental-managed-runtime-token'],
            }
          : {}),
        ...(managedRuntimeBrokerUrl !== undefined
          ? {
              managedRuntimeBrokerUrl,
            }
          : {}),
        ...(managedRuntimeBrokerToken !== undefined
          ? {
              managedRuntimeBrokerToken,
            }
          : {}),
        ...(argv['hosted-harness-capability-digest'] !== undefined
          ? {
              hostedHarnessCapabilityDigest:
                argv['hosted-harness-capability-digest'],
            }
          : {}),
        ...(argv['writer-idle-timeout-ms'] !== undefined
          ? { writerIdleTimeoutMs: argv['writer-idle-timeout-ms'] }
          : {}),
        ...(argv['channel-idle-timeout-ms'] !== undefined
          ? { channelIdleTimeoutMs: argv['channel-idle-timeout-ms'] }
          : {}),
        ...(argv['idle-acp-reclaim-after-ms'] !== undefined
          ? { idleAcpReclaimAfterMs: argv['idle-acp-reclaim-after-ms'] }
          : {}),
        ...(argv['initialize-timeout-ms'] !== undefined
          ? { initializeTimeoutMs: argv['initialize-timeout-ms'] }
          : {}),
        ...(argv['session-restore-timeout-ms'] !== undefined
          ? {
              sessionRestoreTimeoutMs: argv['session-restore-timeout-ms'],
            }
          : {}),
        ...(argv['session-reap-interval-ms'] !== undefined
          ? { sessionReapIntervalMs: argv['session-reap-interval-ms'] }
          : {}),
        ...(argv['session-idle-timeout-ms'] !== undefined
          ? { sessionIdleTimeoutMs: argv['session-idle-timeout-ms'] }
          : {}),
        ...(argv['session-prompt-settled-close-grace-ms'] !== undefined
          ? {
              sessionPromptSettledCloseGraceMs:
                argv['session-prompt-settled-close-grace-ms'],
            }
          : {}),
        ...(argv['max-sessions-per-child'] !== undefined
          ? { maxSessionsPerChild: argv['max-sessions-per-child'] }
          : {}),
        ...(argv['permission-response-timeout-ms'] !== undefined
          ? {
              permissionResponseTimeoutMs:
                argv['permission-response-timeout-ms'],
            }
          : {}),
        ...(argv['external-tool-guard-mode'] === 'required'
          ? {
              externalToolGuard: {
                mode: 'required' as const,
                endpoint: argv['external-tool-guard-endpoint'] ?? '',
                token: externalToolGuardToken,
                ...(argv['external-tool-guard-timeout-ms'] !== undefined
                  ? {
                      timeoutMs: argv['external-tool-guard-timeout-ms'],
                    }
                  : {}),
              },
            }
          : {}),
        ...(rateLimit ? { rateLimit: true } : {}),
        ...(rateLimitPrompt !== undefined ? { rateLimitPrompt } : {}),
        ...(rateLimitMutation !== undefined ? { rateLimitMutation } : {}),
        ...(rateLimitRead !== undefined ? { rateLimitRead } : {}),
        ...(rateLimitWindowMs !== undefined ? { rateLimitWindowMs } : {}),
        ...(argv.experimentalLsp === true ? { experimentalLsp: true } : {}),
        ...(argv.restoreAskUserQuestion === true
          ? { restoreAskUserQuestion: true }
          : {}),
        ...(channelSelection !== undefined ? { channelSelection } : {}),
        ...(argv['standby-only'] === true ? { standbyOnly: true } : {}),
        ...(argv['standby-pool-size'] !== undefined
          ? { standbyPoolSize: argv['standby-pool-size'] }
          : {}),
        ...(argv['standby-replenish'] !== undefined
          ? { standbyReplenish: argv['standby-replenish'] }
          : {}),
      } satisfies Parameters<typeof runQwenServe>[0];
      if (openWithAuth) {
        const { applyOpenWithAuth } = await import('../../open-with-auth.js');
        applyOpenWithAuth(serveOptions);
      }
      if (
        validateExecutionSandboxSelection(readOperatorSandboxSettings()) &&
        (argv['local-control'] ||
          argv['join'] ||
          argv['agent-host-server'] ||
          argv['experimental-managed-agents'] ||
          argv['experimental-managed-runtime-worker'] ||
          argv['experimental-managed-runtime-auto-local'] ||
          argv['experimental-managed-runtime-url'] !== undefined)
      ) {
        throw new InvalidExecutionSandboxConfigError(
          'tools.executionSandbox does not support qwen serve with local control, agent host join, or managed runtime flags.',
        );
      }
      const handle = await runQwenServe(serveOptions, launchDeps);
      const joined = argv['join'] ? parseJoinLink(argv['join']) : undefined;
      const hostTarget = joined
        ? { ...joined, token: agentHostEnrollmentToken }
        : argv['agent-host-server'] && argv['agent-host-workspace-id']
          ? {
              serverUrl: argv['agent-host-server'],
              workspaceId: argv['agent-host-workspace-id'],
              token: agentHostEnrollmentToken,
            }
          : undefined;
      if (hostTarget) {
        try {
          await handle.runtimeReady;
          const runtime = handle.getPrimaryWorkspaceRuntime();
          if (
            !runtime?.trusted ||
            !runtime.generationGuard ||
            runtime.generationGuard.closed
          ) {
            throw new Error(
              'Agent Host join requires a trusted active workspace.',
            );
          }
          const { startAgentHostConnection } = await import(
            '../../agent-host-client.js'
          );
          await startAgentHostConnection({
            bridge: runtime.bridge,
            localWorkspaceId: runtime.workspaceId,
            serverUrl: hostTarget.serverUrl,
            workspaceId: hostTarget.workspaceId,
            workspaceCwd: runtime.workspaceCwd,
            allowHttp: argv['agent-host-allow-http'] === true,
            generationGuard: runtime.generationGuard,
            ...(hostTarget.token ? { enrollmentToken: hostTarget.token } : {}),
            ...(argv['agent-host-name']
              ? { name: argv['agent-host-name'] }
              : {}),
          });
        } catch (error) {
          await handle.close().catch(() => undefined);
          throw error;
        }
      }
      // Saved Host connections (`qwen agents join`) of every trusted
      // workspace are restored by the daemon itself (serve/server.ts).
      // Open the Web Shell in a browser once the listener is up (best-effort;
      // never throws — see maybeOpenWebShellBrowser).
      if (argv['local-control']) {
        try {
          // Sleep inhibition moved into the service: it is held for as long as
          // the LAN listener is up and released when it goes down, rather than
          // for the lifetime of the process regardless.
          await startLocalControl(handle, argv['local-control-address']);
        } catch (err) {
          await handle.close().catch(() => undefined);
          throw err;
        }
      }
      await maybeOpenWebShellBrowser(handle, open, openWithAuth);
    } catch (err) {
      if (err instanceof InvalidExecutionSandboxConfigError) throw err;
      writeStderrLine(
        `qwen serve: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
    await blockForever();
  },
};
