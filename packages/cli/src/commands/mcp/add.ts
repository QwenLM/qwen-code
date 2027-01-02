/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// File for 'qwen mcp add' command
import type { CommandModule } from 'yargs';
import { loadSettings, SettingScope } from '../../config/settings.js';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import type {
  MCPServerConfig,
  MCPOAuthConfig,
} from '@qwen-code/qwen-code-core';

// Node.js timers clamp delays above 2^31 - 1 ms to 1 ms.
const MAX_TIMEOUT_MS = 2_147_483_647;

// yargs reports a list flag in three shapes without usable values, and an
// unset list (no filter) differs from an empty one (allow none): an omitted
// flag is `undefined` (unset), a negated flag such as `--no-include-tools` is
// `[false]` (unset), and a flag given with no value is `[]` (empty). A
// negation given alongside values (`['a', false]`) is ignored: the explicit
// values win.
function splitCommaList(values: unknown[] | undefined): string[] | undefined {
  if (values === undefined) return undefined;
  const strings = values.filter(
    (value): value is string => typeof value === 'string',
  );
  if (strings.length === 0) return values.length ? undefined : [];
  return strings
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean);
}

async function addMcpServer(
  name: string,
  commandOrUrl: string,
  args: Array<string | number> | undefined,
  options: {
    scope: string;
    transport: string;
    env: string[] | undefined;
    header: string[] | undefined;
    timeout?: number | number[];
    trust?: boolean;
    description?: string;
    includeTools?: string[];
    excludeTools?: string[];
    oauthEnabled?: boolean;
    oauthClientId?: string;
    oauthClientSecret?: string;
    oauthRedirectUri?: string;
    oauthAuthorizationUrl?: string;
    oauthTokenUrl?: string;
    oauthScopes?: unknown[];
    oauthAudience?: unknown[];
    oauthRegistrationUrl?: string;
  },
) {
  const {
    scope,
    transport,
    env,
    header,
    timeout,
    trust,
    description,
    includeTools,
    excludeTools,
    oauthEnabled,
    oauthClientId,
    oauthClientSecret,
    oauthRedirectUri,
    oauthAuthorizationUrl,
    oauthTokenUrl,
    oauthScopes,
    oauthAudience,
    oauthRegistrationUrl,
  } = options;

  if (!name || !name.trim()) {
    writeStderrLine(
      'Error: Server name is required and cannot be empty. Make sure no unknown options appear before <name>.',
    );
    process.exit(1);
  }

  if (!commandOrUrl || !commandOrUrl.trim()) {
    writeStderrLine(
      'Error: Server command or URL is required and cannot be empty. Make sure no unknown options appear before <commandOrUrl>.',
    );
    process.exit(1);
  }

  if (Array.isArray(timeout)) {
    writeStderrLine('Error: pass --timeout once.');
    process.exit(1);
  }

  if (
    timeout !== undefined &&
    (!Number.isInteger(timeout) || timeout <= 0 || timeout > MAX_TIMEOUT_MS)
  ) {
    writeStderrLine(
      `Error: --timeout must be a positive integer up to ${MAX_TIMEOUT_MS} (in milliseconds).`,
    );
    process.exit(1);
  }

  const settings = loadSettings(process.cwd());
  const inHome = settings.workspace.path === settings.user.path;

  if (scope === 'project' && inHome) {
    writeStderrLine(
      'Error: Please use --scope user to edit settings in the home directory.',
    );
    process.exit(1);
  }

  const settingsScope =
    scope === 'user' ? SettingScope.User : SettingScope.Workspace;

  let newServer: Partial<MCPServerConfig> = {};

  const scopes = splitCommaList(oauthScopes);
  const audiences = splitCommaList(oauthAudience);

  const hasOAuth = Boolean(
    oauthEnabled ||
      oauthClientId ||
      oauthClientSecret ||
      oauthRedirectUri ||
      oauthAuthorizationUrl ||
      oauthTokenUrl ||
      (scopes && scopes.length > 0) ||
      (audiences && audiences.length > 0) ||
      oauthRegistrationUrl,
  );

  // OAuth only applies to remote HTTP/SSE transports. Reject mixing with stdio
  // so users don't silently persist unused configuration.
  if (hasOAuth && transport === 'stdio') {
    writeStderrLine(
      'Error: OAuth options (--oauth-*) are only supported with --transport sse or --transport http.',
    );
    process.exit(1);
  }

  const oauthConfig: MCPOAuthConfig | undefined = hasOAuth
    ? {
        enabled: true,
        ...(oauthClientId && { clientId: oauthClientId }),
        ...(oauthClientSecret && { clientSecret: oauthClientSecret }),
        ...(oauthRedirectUri && { redirectUri: oauthRedirectUri }),
        ...(oauthAuthorizationUrl && {
          authorizationUrl: oauthAuthorizationUrl,
        }),
        ...(oauthTokenUrl && { tokenUrl: oauthTokenUrl }),
        ...(scopes && scopes.length > 0 && { scopes }),
        ...(audiences && audiences.length > 0 && { audiences }),
        ...(oauthRegistrationUrl && {
          registrationUrl: oauthRegistrationUrl,
        }),
      }
    : undefined;

  const headers = header?.reduce(
    (acc, curr) => {
      const [key, ...valueParts] = curr.split(':');
      const value = valueParts.join(':').trim();
      if (key.trim() && value) {
        acc[key.trim()] = value;
      }
      return acc;
    },
    {} as Record<string, string>,
  );

  switch (transport) {
    case 'sse':
      newServer = {
        url: commandOrUrl,
        headers,
        timeout,
        trust,
        description,
        includeTools,
        excludeTools,
        oauth: oauthConfig,
      };
      break;
    case 'http':
      newServer = {
        httpUrl: commandOrUrl,
        headers,
        timeout,
        trust,
        description,
        includeTools,
        excludeTools,
        oauth: oauthConfig,
      };
      break;
    case 'stdio':
    default:
      newServer = {
        command: commandOrUrl,
        args: args?.map(String),
        env: env?.reduce(
          (acc, curr) => {
            const separator = curr.indexOf('=');
            if (separator === -1) {
              return acc;
            }
            const key = curr.slice(0, separator);
            const value = curr.slice(separator + 1);
            if (key && value) {
              acc[key] = value;
            }
            return acc;
          },
          {} as Record<string, string>,
        ),
        timeout,
        trust,
        description,
        includeTools,
        excludeTools,
      };
      break;
  }

  const existingSettings = settings.forScope(settingsScope).settings;
  const mcpServers = existingSettings.mcpServers || {};

  const isExistingServer = !!mcpServers[name];
  if (isExistingServer) {
    writeStdoutLine(
      `MCP server "${name}" is already configured within ${scope} settings.`,
    );
  }

  mcpServers[name] = newServer as MCPServerConfig;

  settings.setValue(settingsScope, 'mcpServers', mcpServers);

  if (isExistingServer) {
    writeStdoutLine(`MCP server "${name}" updated in ${scope} settings.`);
  } else {
    writeStdoutLine(
      `MCP server "${name}" added to ${scope} settings. (${transport})`,
    );
  }
}

export const addCommand: CommandModule = {
  command: 'add <name> <commandOrUrl> [args...]',
  describe: 'Add a server',
  builder: (yargs) =>
    yargs
      .usage('Usage: qwen mcp add [options] <name> <commandOrUrl> [args...]')
      .parserConfiguration({
        'unknown-options-as-args': true, // Pass unknown options as server args
        'populate--': true, // Populate server args after -- separator
      })
      .positional('name', {
        describe: 'Name of the server',
        type: 'string',
        demandOption: true,
      })
      .positional('commandOrUrl', {
        describe: 'Command (stdio) or URL (sse, http)',
        type: 'string',
        demandOption: true,
      })
      .option('scope', {
        alias: 's',
        describe: 'Configuration scope (user or project)',
        type: 'string',
        default: 'user',
        choices: ['user', 'project'],
      })
      .option('transport', {
        alias: 't',
        describe:
          'Transport type (stdio, sse, http). Auto-detected from URL if not specified.',
        type: 'string',
        choices: ['stdio', 'sse', 'http'],
      })
      .option('env', {
        alias: 'e',
        describe: 'Set environment variables (e.g. -e KEY=value)',
        type: 'array',
        string: true,
        nargs: 1,
      })
      .option('header', {
        alias: 'H',
        describe:
          'Set HTTP headers for SSE and HTTP transports (e.g. -H "X-Api-Key: abc123" -H "Authorization: Bearer abc123")',
        type: 'array',
        string: true,
        nargs: 1,
      })
      .option('timeout', {
        describe: 'Set connection timeout in milliseconds',
        type: 'number',
        requiresArg: true,
      })
      .option('trust', {
        describe:
          'Trust the server (bypass its tool call confirmations in a trusted workspace)',
        type: 'boolean',
      })
      .option('description', {
        describe: 'Set the description for the server',
        type: 'string',
      })
      .option('include-tools', {
        describe: 'A comma-separated list of tools to include',
        type: 'array',
        string: true,
      })
      .option('exclude-tools', {
        describe: 'A comma-separated list of tools to exclude',
        type: 'array',
        string: true,
      })
      .option('oauth-enabled', {
        describe:
          'Enable OAuth for the MCP server (for example to use OAuth discovery without other --oauth-* options)',
        type: 'boolean',
      })
      .option('oauth-client-id', {
        describe: 'OAuth client ID for MCP server authentication',
        type: 'string',
      })
      .option('oauth-client-secret', {
        describe: 'OAuth client secret for MCP server authentication',
        type: 'string',
      })
      .option('oauth-redirect-uri', {
        describe:
          'OAuth redirect URI (e.g., https://your-server.com/oauth/callback). Defaults to localhost for local setups.',
        type: 'string',
      })
      .option('oauth-authorization-url', {
        describe: 'OAuth authorization URL',
        type: 'string',
      })
      .option('oauth-token-url', {
        describe: 'OAuth token URL',
        type: 'string',
      })
      .option('oauth-scopes', {
        describe: 'OAuth scopes (comma-separated)',
        type: 'array',
        string: true,
      })
      .option('oauth-audience', {
        describe: 'OAuth audiences (comma-separated)',
        type: 'array',
        string: true,
      })
      .option('oauth-registration-url', {
        describe: 'OAuth dynamic client registration URL',
        type: 'string',
      })
      .middleware((argv) => {
        // Handle -- separator args as server args if present
        if (argv['--']) {
          const existingArgs = (argv['args'] as Array<string | number>) || [];
          argv['args'] = [...existingArgs, ...(argv['--'] as string[])];
        }

        // Auto-detect transport from URL if not explicitly specified
        if (!argv['transport']) {
          const commandOrUrl = argv['commandOrUrl'] as string;
          if (commandOrUrl && /^https?:\/\//i.test(commandOrUrl)) {
            argv['transport'] = 'http';
          } else {
            argv['transport'] = 'stdio';
          }
        }
      }),
  handler: async (argv) => {
    await addMcpServer(
      argv['name'] as string,
      argv['commandOrUrl'] as string,
      argv['args'] as Array<string | number>,
      {
        scope: argv['scope'] as string,
        transport: argv['transport'] as string,
        env: argv['env'] as string[],
        header: argv['header'] as string[],
        timeout: argv['timeout'] as number | number[] | undefined,
        trust: argv['trust'] as boolean | undefined,
        description: argv['description'] as string | undefined,
        includeTools: splitCommaList(
          argv['includeTools'] as unknown[] | undefined,
        ),
        excludeTools: splitCommaList(
          argv['excludeTools'] as unknown[] | undefined,
        ),
        oauthEnabled: argv['oauthEnabled'] as boolean | undefined,
        oauthClientId: argv['oauthClientId'] as string | undefined,
        oauthClientSecret: argv['oauthClientSecret'] as string | undefined,
        oauthRedirectUri: argv['oauthRedirectUri'] as string | undefined,
        oauthAuthorizationUrl: argv['oauthAuthorizationUrl'] as
          | string
          | undefined,
        oauthTokenUrl: argv['oauthTokenUrl'] as string | undefined,
        oauthScopes: argv['oauthScopes'] as unknown[] | undefined,
        oauthAudience: argv['oauthAudience'] as unknown[] | undefined,
        oauthRegistrationUrl: argv['oauthRegistrationUrl'] as
          | string
          | undefined,
      },
    );
  },
};
