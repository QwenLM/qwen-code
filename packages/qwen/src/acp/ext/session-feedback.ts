/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import type {
  BridgeSessionFeedbackRequest,
  BridgeSessionFeedbackResult,
} from '@qwen-code/acp-protocol/child/families/generation.js';
import {
  isProxyActiveForUrl,
  proxiedFetch,
  resolveProxyFromEnvironment,
  runLogger,
  type Config,
} from '@qwen-code/core';
import { parseSettingsText } from '@qwen-code/resource';
import {
  getGlobalQwenDirLite,
  getSystemDefaultsPath,
  getSystemSettingsPath,
  SETTINGS_DIRECTORY_NAME,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import { isLegacyFolderTrusted } from '../../legacy-folder-trust.js';
import { asWireRecord } from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';
import { describeApprovalMode } from './session-approval-mode.js';

export const USER_FEEDBACK_RATING = {
  BAD: 1,
  FINE: 2,
  GOOD: 3,
} as const;

export type UserFeedbackRatingValue =
  (typeof USER_FEEDBACK_RATING)[keyof typeof USER_FEEDBACK_RATING];

export const RUM_USAGE_STATS_HOSTNAME =
  'gb4w8c3ygj-default-sea.rum.aliyuncs.com';
export const RUM_USAGE_STATS_PATH = '/';
export const RUM_USAGE_STATS_URL = `https://${RUM_USAGE_STATS_HOSTNAME}${RUM_USAGE_STATS_PATH}`;
export const RUM_APP_ID = 'gb4w8c3ygj@851d5d500f08f92';

const RUM_REQUEST_TIMEOUT_MS = 5_000;

export interface RumFeedbackEvent {
  readonly timestamp: number;
  readonly event_type: 'action';
  readonly type: 'user';
  readonly name: 'user_feedback';
  readonly properties: {
    readonly session_id: string;
    readonly rating: UserFeedbackRatingValue;
    readonly model: string;
    readonly approval_mode: string;
    readonly prompt_id: string;
  };
}

export interface RumFeedbackPayload {
  readonly app: {
    readonly id: string;
    readonly env: string;
    readonly version: string;
    readonly type: 'cli';
    readonly channel?: string;
  };
  readonly user: {
    readonly id: string;
  };
  readonly session: {
    readonly id: string;
  };
  readonly view: {
    readonly id: string;
    readonly name: 'qwen-code-cli';
  };
  readonly os: {
    readonly type: string;
    readonly version: string;
  };
  readonly events: readonly [RumFeedbackEvent];
  readonly properties: {
    readonly model: string;
  };
  readonly _v: string;
}

export type SessionFeedbackConfig = Pick<
  Config,
  'getModel' | 'getPermissionMode' | 'isPlanMode'
> & {
  getCliVersion?(): string;
  getUsageStatisticsEnabled?(): boolean;
  getProxy?(): string | undefined;
  getWorkingDir?(): string;
  getTargetDir?(): string;
  getSessionArtifactProjectRoot?(): string;
};

export interface SessionFeedbackHost {
  isLive(sessionId: string): boolean;
  getSessionConfig(sessionId: string): SessionFeedbackConfig | undefined;
  getPrimaryDirectory(): string;
  isTrusted?(workspaceDir: string): boolean;
  flagSettings?: Readonly<Record<string, unknown>>;
  env?: Readonly<NodeJS.ProcessEnv>;
  getSystemDefaultsPath?: () => string;
  getSystemSettingsPath?: () => string;
  sendRumPayload?: (payload: RumFeedbackPayload) => void | Promise<void>;
  now?: () => number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonicalDirSync(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function resolveHomeDir(env: Readonly<NodeJS.ProcessEnv>): string {
  const fromEnv = env['HOME'] || env['USERPROFILE'];
  return fromEnv && fromEnv.length > 0 ? fromEnv : os.homedir();
}

function isWorkspaceSettingsActive(
  workspaceDir: string,
  env: Readonly<NodeJS.ProcessEnv>,
): boolean {
  const homeDir = resolveHomeDir(env);
  if (homeDir && canonicalDirSync(workspaceDir) === canonicalDirSync(homeDir)) {
    return false;
  }
  const workspaceConfigDir = path.join(workspaceDir, SETTINGS_DIRECTORY_NAME);
  return (
    canonicalDirSync(workspaceConfigDir) !==
    canonicalDirSync(getGlobalQwenDirLite(env))
  );
}

function readSettingsFile(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = parseSettingsText(readFileSync(filePath, 'utf8'));
    return isPlainRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readEnableUserFeedbackFlag(
  settings: Readonly<Record<string, unknown>> | undefined,
): boolean | undefined {
  if (!settings) return undefined;
  const ui = settings['ui'];
  if (!isPlainRecord(ui)) return undefined;
  return typeof ui['enableUserFeedback'] === 'boolean'
    ? ui['enableUserFeedback']
    : undefined;
}

export function isUserFeedbackEnabled(
  workspaceDir: string,
  host: Pick<
    SessionFeedbackHost,
    | 'isTrusted'
    | 'flagSettings'
    | 'env'
    | 'getSystemDefaultsPath'
    | 'getSystemSettingsPath'
  >,
): boolean {
  const env = host.env ?? process.env;
  const trusted = host.isTrusted
    ? host.isTrusted(workspaceDir)
    : isLegacyFolderTrusted(workspaceDir);

  let enabled = true;
  const apply = (settings: Readonly<Record<string, unknown>> | undefined) => {
    const value = readEnableUserFeedbackFlag(settings);
    if (value !== undefined) enabled = value;
  };

  apply(
    readSettingsFile(host.getSystemDefaultsPath?.() ?? getSystemDefaultsPath()),
  );
  apply(
    readSettingsFile(path.join(getGlobalQwenDirLite(env), 'settings.json')),
  );

  if (trusted && isWorkspaceSettingsActive(workspaceDir, env)) {
    const workspaceConfigDir = path.join(workspaceDir, SETTINGS_DIRECTORY_NAME);
    apply(readSettingsFile(path.join(workspaceConfigDir, 'settings.json')));
    apply(
      readSettingsFile(path.join(workspaceConfigDir, 'settings.local.json')),
    );
  }

  apply(
    readSettingsFile(host.getSystemSettingsPath?.() ?? getSystemSettingsPath()),
  );
  apply(host.flagSettings);

  return enabled;
}

function isTelemetryOptedOut(
  config: SessionFeedbackConfig,
  env: Readonly<NodeJS.ProcessEnv>,
): boolean {
  if (config.getUsageStatisticsEnabled?.() === false) return true;
  const disabled = env['QWEN_TELEMETRY_DISABLED']?.trim().toLowerCase();
  if (disabled === '1' || disabled === 'true') return true;
  const usageEnv = env['QWEN_USAGE_STATISTICS_ENABLED'];
  if (usageEnv !== undefined && usageEnv !== 'true' && usageEnv !== '1') {
    return true;
  }
  return false;
}

function readInstallationId(env: Readonly<NodeJS.ProcessEnv>): string {
  try {
    const idPath = path.join(getGlobalQwenDirLite(env), 'installation_id');
    if (existsSync(idPath)) {
      const value = readFileSync(idPath, 'utf8').trim();
      if (value.length > 0) return value;
    }
  } catch {
    // Best-effort read; fall back to unknown.
  }
  return 'unknown';
}

function readSourceChannel(
  env: Readonly<NodeJS.ProcessEnv>,
): string | undefined {
  const globalDir = getGlobalQwenDirLite(env);
  const primaryPath = path.join(globalDir, 'source.json');
  const legacyPath = path.join(resolveHomeDir(env), '.qwen', 'source.json');
  const candidates =
    path.normalize(primaryPath) !== path.normalize(legacyPath)
      ? [primaryPath, legacyPath]
      : [primaryPath];

  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      const parsed: unknown = JSON.parse(readFileSync(candidate, 'utf8'));
      if (
        isPlainRecord(parsed) &&
        typeof parsed['source'] === 'string' &&
        parsed['source'].length > 0 &&
        parsed['source'] !== 'unknown'
      ) {
        return parsed['source'];
      }
    } catch {
      // Ignore malformed source.json.
    }
  }
  return undefined;
}

export function resolveRumProxyUrl(
  config: Pick<SessionFeedbackConfig, 'getProxy'>,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): string | undefined {
  const candidate =
    config.getProxy?.()?.trim() ||
    resolveProxyFromEnvironment(env as NodeJS.ProcessEnv)?.proxy;
  if (!candidate) return undefined;
  return isProxyActiveForUrl(candidate, new URL(RUM_USAGE_STATS_URL))
    ? candidate
    : undefined;
}

async function defaultSendRumPayload(
  payload: RumFeedbackPayload,
  proxyUrl?: string,
): Promise<void> {
  let body: string;
  try {
    body = JSON.stringify(payload);
  } catch (error) {
    runLogger.debug(
      '[session-feedback] Failed to serialize RUM payload:',
      error,
    );
    return;
  }
  try {
    const response = await proxiedFetch(
      RUM_USAGE_STATS_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body,
        signal: AbortSignal.timeout(RUM_REQUEST_TIMEOUT_MS),
      },
      proxyUrl ? { proxyUrl } : {},
    );
    if (!response.ok) {
      runLogger.debug(
        `[session-feedback] RUM upload returned status ${response.status}`,
      );
    }
    await response.body?.cancel().catch(() => {});
  } catch (error) {
    runLogger.debug('[session-feedback] RUM upload failed:', error);
  }
}

export async function handleSessionFeedback(
  params: { sessionId: string } & BridgeSessionFeedbackRequest,
  host: SessionFeedbackHost,
): Promise<BridgeSessionFeedbackResult> {
  const raw = asWireRecord(params);
  const rawSessionId = raw['sessionId'];
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const promptId = raw['promptId'];
  if (typeof promptId !== 'string' || promptId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing promptId');
  }
  const rating = raw['rating'];
  if (rating !== 'up' && rating !== 'down') {
    throw RequestError.invalidParams(
      undefined,
      "`rating` must be 'up' or 'down'",
    );
  }

  const sessionId = normalizeSessionId(rawSessionId);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }

  const config = host.getSessionConfig(sessionId);
  if (!config) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }

  const workspaceDir =
    config.getSessionArtifactProjectRoot?.() ??
    config.getWorkingDir?.() ??
    config.getTargetDir?.() ??
    host.getPrimaryDirectory();

  if (!isUserFeedbackEnabled(workspaceDir, host)) {
    return { recorded: false };
  }

  const env = host.env ?? process.env;
  if (!isTelemetryOptedOut(config, env)) {
    const version = config.getCliVersion?.() || 'unknown';
    const model = config.getModel() || '';
    const approvalMode = describeApprovalMode(config).mode;
    const installationId = readInstallationId(env);
    const channel = readSourceChannel(env);
    const mappedRating =
      rating === 'up' ? USER_FEEDBACK_RATING.GOOD : USER_FEEDBACK_RATING.BAD;

    const payload: RumFeedbackPayload = {
      app: {
        id: RUM_APP_ID,
        env: env['DEBUG'] ? 'dev' : 'prod',
        version,
        type: 'cli',
        ...(channel ? { channel } : {}),
      },
      user: {
        id: `user-${installationId}`,
      },
      session: {
        id: sessionId,
      },
      view: {
        id: sessionId,
        name: 'qwen-code-cli',
      },
      os: {
        type: os.platform(),
        version: os.release(),
      },
      events: [
        {
          timestamp: (host.now ?? Date.now)(),
          event_type: 'action',
          type: 'user',
          name: 'user_feedback',
          properties: {
            session_id: sessionId,
            rating: mappedRating,
            model,
            approval_mode: approvalMode,
            prompt_id: promptId,
          },
        },
      ],
      properties: {
        model,
      },
      _v: `qwen-code@${version}`,
    };

    const proxyUrl = resolveRumProxyUrl(config, env);
    const send =
      host.sendRumPayload ??
      ((rumPayload: RumFeedbackPayload) =>
        defaultSendRumPayload(rumPayload, proxyUrl));
    void Promise.resolve()
      .then(() => send(payload))
      .catch((error) => {
        runLogger.debug('[session-feedback] RUM dispatch failed:', error);
      });
  }

  return { recorded: true };
}
