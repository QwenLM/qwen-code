/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  loadRemoteOAuthConfigFile,
  resolveRemoteOAuthConfig,
} from './config.js';
import { createRemoteOAuthRuntime, type RemoteOAuthRuntime } from './routes.js';

export interface BootstrapRemoteOAuthInput {
  oauthConfigPath?: string;
  settingsOAuth?: unknown;
  profile?: string;
  requireAuth?: boolean;
  token?: string;
  tokenEnvName?: string;
  env: Readonly<NodeJS.ProcessEnv>;
  daemonLogBaseDir: string;
  daemonLog: DaemonLogger;
  writeStderrLine: (line: string) => void;
}

export function bootstrapRemoteOAuthRuntime(
  input: BootstrapRemoteOAuthInput,
): RemoteOAuthRuntime | undefined {
  let runtime: RemoteOAuthRuntime | undefined;
  if (input.profile !== 'hosted-harness') {
    const configPath =
      input.oauthConfigPath?.trim() ||
      input.env['QWEN_SERVE_OAUTH_CONFIG']?.trim() ||
      undefined;
    if (configPath !== undefined || input.settingsOAuth !== undefined) {
      const rawConfig =
        configPath !== undefined
          ? loadRemoteOAuthConfigFile(configPath, process.cwd())
          : input.settingsOAuth;
      const resolved = resolveRemoteOAuthConfig(rawConfig, input.env);
      if (resolved) {
        for (const warning of resolved.warnings) {
          input.writeStderrLine(`qwen serve: ${warning}`);
          input.daemonLog.warn(warning);
        }
        runtime = createRemoteOAuthRuntime({
          config: resolved,
          runtimeDir: path.dirname(input.daemonLogBaseDir),
          daemonLog: input.daemonLog,
          env: input.env,
        });
      }
    }
  }
  if (input.requireAuth && !input.token && !runtime) {
    throw new Error(
      `Refusing to start with --require-auth set but no bearer token configured. Set ${input.tokenEnvName ?? 'QWEN_SERVER_TOKEN'} or pass --token, or omit --require-auth to keep the loopback developer default.`,
    );
  }
  return runtime;
}
