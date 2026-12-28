/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { StdioClientTransport  } from '@modelcontextprotocol/client/stdio';
import type { Transport  } from '@modelcontextprotocol/client';
import { ContainedStdioClientTransport } from './containedStdioTransport.js';
import {
  CLI_IDENTIFICATION_ENV_VAR,
  CLI_IDENTIFICATION_ENV_VAR_VALUE,
} from '../../services/shellExecutionService.js';
import { sanitizeEnvironment } from '../../services/environmentSanitization.js';
import { expandMcpEnvVars } from '../mcpEnvExpansion.js';
import { getMcpProcessEnvironment } from '../mcpServerConfig.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  applyStdioShellPrefix,
  resolveShellPrefix,
} from '../../utils/shell/shellPrefix.js';
import { getPluginEnvironment } from './transport/support.js';
import { withRequestContextMetaTransport } from './transport/requestContext.js';
import type {
  McpConnectOutcome,
  McpConnectRequest,
  McpConnector,
  McpConnectorContext,
} from './types.js';

/**
 * stdio connector: spawns the server process. Owns the trust-folder check, the
 * environment sanitization that keeps host secrets out of the child, and the
 * shell prefix.
 */
export class StdioMcpConnector implements McpConnector {
  async connect(
    request: McpConnectRequest,
    ctx: McpConnectorContext,
  ): Promise<McpConnectOutcome> {
    return {
      transport: await buildStdioTransport(request, ctx),
    };
  }
}

async function buildStdioTransport(  request: McpConnectRequest,
  ctx: McpConnectorContext,
): Promise<Transport> {
  {
    const { serverName, config } = request;
    const cliConfig = ctx.cliConfig;
    if (!cliConfig.isTrustedFolder() && config.scope !== 'dynamic') {
      throw new Error(
        `MCP server '${serverName}' uses stdio transport but current folder is not trusted. Trust this folder to enable it.`,
      );
    }
    const pluginEnv = getPluginEnvironment(config.plugin);
    const baseEnv = getMcpProcessEnvironment(config);
    const expansionEnv = { ...baseEnv, ...pluginEnv };

    // Sanitize the base process environment so system-wide secrets do not leak
    // into a server the user merely configured.
    const sanitizedEnv = sanitizeEnvironment(expansionEnv, {
      ...cliConfig.sanitizationConfig,
      enableEnvironmentVariableRedaction: true,
    });

    const finalEnv: Record<string, string> = {
      [CLI_IDENTIFICATION_ENV_VAR]: CLI_IDENTIFICATION_ENV_VAR_VALUE,
      ...pluginEnv,
    };
    for (const [key, value] of Object.entries(sanitizedEnv)) {
      if (value !== undefined) {
        finalEnv[key] = value;
      }
    }

    if (config.env) {
      for (const [key, value] of Object.entries(config.env)) {
        finalEnv[key] = expandMcpEnvVars(value, expansionEnv);
      }
    }

    // The host may pass its bundled runtime as an environment variable
    // (`${QODER_NODE_RUNTIME}`), which must reach the executable path too.
    const command = expandMcpEnvVars(config.command!, expansionEnv);
    const originalArgs = config.args ?? [];
    const prefix = resolveShellPrefix(baseEnv);
    const launchConfig = prefix
      ? applyStdioShellPrefix(command, originalArgs, prefix)
      : { command, args: originalArgs };

    const transport = withRequestContextMetaTransport(
      new ContainedStdioClientTransport({
        command: launchConfig.command,
        args: launchConfig.args,
        env: finalEnv,
        cwd: config.cwd,
        stderr: 'pipe',
      }),
    );

    runLogger.log(
      `[mcp] stdio spawn prepared server=${serverName} command=${launchConfig.command} args=${launchConfig.args.length} cwd=${config.cwd ? 'configured' : 'inherit'} envKeys=${Object.keys(finalEnv).length} shellPrefix=${prefix ? 'yes' : 'no'}`,
    );

    if (ctx.debugMode) {
      attachStderrLogging(serverName, transport);
    }
    return transport;
  }
}

function attachStderrLogging(serverName: string, transport: Transport): void {
  if (transport instanceof StdioClientTransport && transport.stderr) {
    transport.stderr.on('data', (data) => {
      runLogger.debug(
        `[DEBUG] [MCP STDERR (${serverName})]: `,
        data.toString().trim(),
      );
    });
  }
}
