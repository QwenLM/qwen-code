/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// File for 'qwen mcp list' command
import type { CommandModule } from 'yargs';
import { loadSettings } from '../../config/settings.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import type { MCPServerConfig } from '@qwen-code/qwen-code-core';
import {
  MCPServerStatus,
  appendStderrContext,
  createMcpClient,
  createTransport,
  ExtensionManager,
  getErrorMessage,
  getMCPServerLastError,
  getStderrTail,
  isGatedMcpScope,
  recordMCPServerLastError,
  runWithTimeout,
  sanitizeStderrText,
  truncateMiddleSafeUtf16,
} from '@qwen-code/qwen-code-core';
import { resolveProjectMcpServerEnvVars } from '@qwen-code/qwen-code-core/tools/mcp-env-resolver.js';
import { matchesAnyServerPattern } from '@qwen-code/qwen-code-core/config/mcp-server-config.js';
import { isSafeModeEnv } from '@qwen-code/qwen-code-core/utils/safe-mode.js';
import { isWorkspaceTrusted } from '../../config/trustedFolders.js';
import { assembleMcpServers } from '../../config/mcpServers.js';
import { loadMcpApprovals } from '../../config/mcpApprovals.js';
import { getCurrentLanguage } from '../../i18n/index.js';

const COLOR_GREEN = '\u001b[32m';
const COLOR_YELLOW = '\u001b[33m';
const COLOR_RED = '\u001b[31m';
const RESET_COLOR = '\u001b[0m';
// Stdio `createMcpClient` spends up to 5s on `server/discover` before
// falling back to `initialize`. The list probe must keep leftover
// budget for that handshake, or silent legacy servers time out as
// Disconnected after R13-1 started sharing the session factory.
const MCP_CONNECT_TIMEOUT_MS = 10_000;
const MCP_LIST_ERROR_SUMMARY_MAX_CHARS = 300;
const ERROR_SUMMARY_STDERR_SEPARATOR = ' — stderr: ';

function foldLines(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(' | ');
}

/**
 * Folds a recorded MCP cause into one bounded line. Shared with `mcp reconnect`,
 * which interpolates the same value into a single-line status sentence.
 */
export function formatMcpErrorSummary(rawError: string): string {
  const normalized = sanitizeStderrText(rawError);
  const markerMatch = /\nstderr:(?:\n| )/.exec(normalized);
  if (markerMatch && markerMatch.index !== undefined) {
    const base = foldLines(normalized.slice(0, markerMatch.index));
    const tail = foldLines(
      normalized.slice(markerMatch.index + markerMatch[0].length),
    );
    if (tail) {
      const combined = `${base}${base ? ERROR_SUMMARY_STDERR_SEPARATOR : ''}${tail}`;
      if (combined.length <= MCP_LIST_ERROR_SUMMARY_MAX_CHARS) {
        return combined;
      }
      const separator = base ? ERROR_SUMMARY_STDERR_SEPARATOR : '';
      const maxBase = Math.min(
        base.length,
        Math.floor((MCP_LIST_ERROR_SUMMARY_MAX_CHARS - separator.length) / 2),
      );
      const boundedBase = truncateMiddleSafeUtf16(base, maxBase);
      const tailBudget = Math.max(
        1,
        MCP_LIST_ERROR_SUMMARY_MAX_CHARS -
          boundedBase.length -
          separator.length,
      );
      return `${boundedBase}${separator}${truncateMiddleSafeUtf16(tail, tailBudget)}`;
    }
  }
  return truncateMiddleSafeUtf16(
    foldLines(normalized),
    MCP_LIST_ERROR_SUMMARY_MAX_CHARS,
  );
}

/**
 * Collects the values that post-approval expansion resolved into a project
 * server's execution/connection fields. Only values that actually changed from
 * the authored template are secrets; unchanged literals are not redacted.
 */
function collectExpandedMcpSecrets(
  original: MCPServerConfig,
  expanded: MCPServerConfig,
): string[] {
  const secrets = new Set<string>();
  const addIfChanged = (before: unknown, after: unknown): void => {
    if (typeof after === 'string' && after.length > 0 && after !== before) {
      secrets.add(after);
    }
  };
  for (const field of ['command', 'cwd', 'url', 'httpUrl', 'tcp'] as const) {
    addIfChanged(original[field], expanded[field]);
  }
  const originalArgs = Array.isArray(original.args) ? original.args : [];
  if (Array.isArray(expanded.args)) {
    expanded.args.forEach((arg, index) =>
      addIfChanged(originalArgs[index], arg),
    );
  }
  for (const field of ['env', 'headers'] as const) {
    const before = original[field];
    const after = expanded[field];
    if (after && typeof after === 'object') {
      for (const [key, value] of Object.entries(after)) {
        const beforeValue =
          before && typeof before === 'object'
            ? (before as Record<string, string>)[key]
            : undefined;
        addIfChanged(beforeValue, value);
      }
    }
  }
  return [...secrets];
}

/**
 * Scrubs resolved secrets from a probe error before it is printed. An expanded
 * project server received real credential values, and a child that logs its
 * argv/env would otherwise print them to the terminal and to CI logs; before
 * expansion the child only ever saw the literal `${VAR}`. The shared
 * formatMcpErrorSummary is also used by `mcp reconnect`, whose doc comment pins
 * the raw cause, so the scrub lives here on the list surface only: drop the
 * child stderr tail for an expanded server and redact the resolved field values
 * from the remaining cause.
 */
function redactExpandedMcpError(
  rawError: string,
  original: MCPServerConfig,
  expanded: MCPServerConfig,
): string {
  const stderrMarker = rawError.indexOf('\nstderr:');
  let base = stderrMarker === -1 ? rawError : rawError.slice(0, stderrMarker);
  for (const secret of collectExpandedMcpSecrets(original, expanded)) {
    base = base.split(secret).join('[redacted]');
  }
  return base;
}

interface McpConnectionResult {
  status: MCPServerStatus;
  timedOut: boolean;
}

async function getMcpServersFromConfig(): Promise<{
  servers: Record<string, MCPServerConfig>;
  display: Record<string, MCPServerConfig>;
  isTrusted: boolean;
  allowedMcpServers: string[] | undefined;
  excludedMcpServers: string[] | undefined;
}> {
  const settings = loadSettings();
  const isTrusted = isWorkspaceTrusted(settings.merged).isTrusted === true;
  const extensionManager = new ExtensionManager({
    isWorkspaceTrusted: isTrusted,
    telemetrySettings: settings.merged.telemetry,
    locale: getCurrentLanguage(),
  });
  await extensionManager.refreshCache();
  const extensions = extensionManager.getLoadedExtensions();
  // Assemble settings + project `.mcp.json` in precedence order (#4615);
  // loading is a pure read — never connects. Extensions fill remaining gaps
  // below, matching `Config.getMcpServers` (extension servers never shadow a
  // configured one).
  const mcpServers: Record<string, MCPServerConfig> = assembleMcpServers(
    settings.merged.mcpServers,
    process.cwd(),
  );
  // Probing needs the hydrated config (Keychain references resolved), but the
  // terminal must keep printing what the extension authored. Record the
  // un-hydrated entry for the display path instead of the substituted one.
  const displayServers: Record<string, MCPServerConfig> = {};
  for (const extension of extensions) {
    if (extension.isActive) {
      Object.entries(
        extensionManager.getRuntimeMcpServers?.(extension) ??
          extension.config.mcpServers ??
          {},
      ).forEach(([key, server]) => {
        if (mcpServers[key]) {
          return;
        }
        mcpServers[key] = {
          ...server,
          extensionName: extension.config.name,
        };
        displayServers[key] = extension.config.mcpServers?.[key] ?? server;
      });
    }
  }
  return {
    servers: mcpServers,
    display: displayServers,
    isTrusted,
    allowedMcpServers: settings.merged.mcp?.allowed,
    excludedMcpServers: settings.merged.mcp?.excluded,
  };
}

async function testMCPConnection(
  serverName: string,
  config: MCPServerConfig,
): Promise<McpConnectionResult> {
  const client = createMcpClient('mcp-test-client', config);

  let transport;
  try {
    // Use the same transport creation logic as core
    transport = await createTransport(serverName, config, false);
  } catch (error) {
    recordMCPServerLastError(serverName, getErrorMessage(error));
    await client.close();
    return { status: MCPServerStatus.DISCONNECTED, timedOut: false };
  }

  try {
    // The SDK timeout only covers initialization after transport.start().
    // Guard the transport startup too so a silent SSE server cannot hang this command.
    await runWithTimeout(
      client.connect(transport, { timeout: MCP_CONNECT_TIMEOUT_MS }),
      MCP_CONNECT_TIMEOUT_MS,
      `MCP connection for ${serverName}`,
    );

    // Connect + version negotiation is the liveness proof. `ping` is
    // absent from the 2026 request registry, so an unconditional ping
    // marks working modern servers Disconnected.
    await client.close();
    return { status: MCPServerStatus.CONNECTED, timedOut: false };
  } catch (error) {
    const timedOut =
      error instanceof Error && error.message.startsWith('Timed out after ');
    try {
      await transport.close();
    } catch {
      // Ignore teardown failures so the original connect error is preserved.
    }
    // Read after teardown: the ring keeps whatever the child emitted while the
    // transport was shutting down, which is often the actual failure reason.
    recordMCPServerLastError(
      serverName,
      appendStderrContext(getErrorMessage(error), getStderrTail(transport)),
    );
    return {
      status: MCPServerStatus.DISCONNECTED,
      timedOut,
    };
  }
}

async function getServerStatus(
  serverName: string,
  server: MCPServerConfig,
): Promise<McpConnectionResult> {
  // Test all server types by attempting actual connection
  return await testMCPConnection(serverName, server);
}

export async function listMcpServers(argv?: {
  safeMode?: boolean;
}): Promise<void> {
  // Honour both the --safe-mode flag (argv) and the QWEN_CODE_SAFE_MODE env
  // form; the flag is resolved by loadCliConfig for sessions but this standalone
  // command receives argv directly.
  const safeMode = argv?.safeMode === true || isSafeModeEnv();
  const {
    servers: mcpServers,
    display: displayServers,
    isTrusted,
    allowedMcpServers,
    excludedMcpServers,
  } = await getMcpServersFromConfig();
  const serverNames = Object.keys(mcpServers);

  if (serverNames.length === 0) {
    writeStdoutLine('No MCP servers configured.');
    return;
  }

  writeStdoutLine('Configured MCP servers:\n');

  const cwd = process.cwd();
  // Lazily loaded only when a gated (project/workspace) server is present, so
  // the common no-gated-server case never touches the approvals store.
  let approvals: ReturnType<typeof loadMcpApprovals> | undefined;

  for (const serverName of serverNames) {
    const server = mcpServers[serverName];

    // Print the authored config, never the hydrated one: the substitution for
    // the connection probe resolves Keychain references into plain text.
    const display = displayServers[serverName] ?? server;
    let serverInfo = `${serverName}: `;
    if (display.httpUrl) {
      serverInfo += `${display.httpUrl} (http)`;
    } else if (display.url) {
      serverInfo += `${display.url} (sse)`;
    } else if (display.command) {
      serverInfo += `${display.command} ${display.args?.join(' ') || ''} (stdio)`;
    }

    // Gated (project `.mcp.json` / workspace `.qwen/settings.json`) servers that
    // are not approved are listed WITHOUT connecting — inspecting an untrusted
    // config must stay side-effect-free (#4615). Only approved / non-gated
    // servers get a live connection test.
    if (isGatedMcpScope(server.scope)) {
      approvals ??= loadMcpApprovals();
      const state = approvals.getState(cwd, serverName, server);
      if (state !== 'approved') {
        const statusText =
          state === 'rejected' ? 'Rejected' : 'Pending approval';
        writeStdoutLine(
          `${COLOR_YELLOW}●${RESET_COLOR} ${serverInfo} - ${statusText}`,
        );
        continue;
      }
    }

    // Never probe extension MCP servers in an untrusted workspace — matches
    // `mcp reconnect`'s fail-closed posture without hiding the listed entry.
    if (!isTrusted && server.extensionName) {
      writeStdoutLine(
        `${COLOR_YELLOW}●${RESET_COLOR} ${serverInfo} - Untrusted workspace`,
      );
      continue;
    }

    // Mirror the runtime's admission gates before expanding/probing. Approvals
    // are keyed by project root + config hash and never consult trust, so an
    // approval granted while trusted survives a later trust revocation (or a
    // fresh untrusted clone at the same path). The runtime refuses untrusted,
    // excluded, and not-allowed servers; expanding here would otherwise read
    // process.env and connect for a server the runtime itself never reaches.
    if (!isTrusted && isGatedMcpScope(server.scope)) {
      writeStdoutLine(
        `${COLOR_YELLOW}●${RESET_COLOR} ${serverInfo} - Untrusted workspace`,
      );
      continue;
    }
    // Safe mode refuses every non-top-tier server (the session keeps only
    // explicit --mcp-config entries). This list map is assembled from settings
    // with no top-tier survivors, so under safe mode none of it may be expanded
    // or probed — regardless of scope. Both the --safe-mode flag and the env
    // form are honoured.
    if (safeMode) {
      writeStdoutLine(
        `${COLOR_YELLOW}●${RESET_COLOR} ${serverInfo} - Safe mode`,
      );
      continue;
    }
    if (matchesAnyServerPattern(serverName, excludedMcpServers)) {
      writeStdoutLine(
        `${COLOR_YELLOW}●${RESET_COLOR} ${serverInfo} - Excluded (mcp.excluded)`,
      );
      continue;
    }
    if (
      allowedMcpServers &&
      !matchesAnyServerPattern(serverName, allowedMcpServers)
    ) {
      writeStdoutLine(
        `${COLOR_YELLOW}●${RESET_COLOR} ${serverInfo} - Not in mcp.allowed`,
      );
      continue;
    }

    const connectConfig =
      server.scope === 'project'
        ? resolveProjectMcpServerEnvVars(server)
        : server;
    const wasExpanded = connectConfig !== server;
    const { status, timedOut } = await getServerStatus(
      serverName,
      connectConfig,
    );

    let statusIndicator = '';
    let statusText = '';
    switch (status) {
      case MCPServerStatus.CONNECTED:
        statusIndicator = COLOR_GREEN + '✓' + RESET_COLOR;
        statusText = 'Connected';
        break;
      case MCPServerStatus.CONNECTING:
        statusIndicator = COLOR_YELLOW + '…' + RESET_COLOR;
        statusText = 'Connecting';
        break;
      case MCPServerStatus.DISCONNECTED:
      default:
        statusIndicator = COLOR_RED + '✗' + RESET_COLOR;
        statusText = timedOut
          ? `Disconnected (timed out after ${MCP_CONNECT_TIMEOUT_MS}ms)`
          : 'Disconnected';
        break;
    }

    writeStdoutLine(`${statusIndicator} ${serverInfo} - ${statusText}`);
    if (status === MCPServerStatus.DISCONNECTED) {
      const lastError = getMCPServerLastError(serverName);
      if (lastError) {
        const safeError = wasExpanded
          ? redactExpandedMcpError(lastError, server, connectConfig)
          : lastError;
        const summary = formatMcpErrorSummary(safeError);
        const redundantTimeout =
          timedOut &&
          !lastError.includes('\nstderr:') &&
          summary.startsWith(`Timed out after ${MCP_CONNECT_TIMEOUT_MS}ms`);
        if (summary && !redundantTimeout) {
          writeStdoutLine(`  Error: ${summary}`);
        }
      }
    }
  }
}

export const listCommand: CommandModule = {
  command: 'list',
  describe: 'List all configured MCP servers',
  builder: (yargs) =>
    yargs.option('safe-mode', {
      type: 'boolean',
      describe:
        'List configured servers without expanding placeholders or connecting',
    }),
  handler: async (argv) => {
    await listMcpServers(argv as { safeMode?: boolean });
  },
};
