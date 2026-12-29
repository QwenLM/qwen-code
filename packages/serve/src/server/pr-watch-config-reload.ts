/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import stripJsonComments from 'strip-json-comments';
import { stripUtf8Bom } from '@qwen-code/settings/config/execution-sandbox-settings.js';
import {
  getGlobalQwenDirLite,
  getSystemDefaultsPath,
  getSystemSettingsPath,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import { resolveEnvVarsInObject } from '@qwen-code/qwen-code-core/envVarResolver';
import {
  getHomeEnvFallbackVarsFastPath,
  mergeSessionPrWatchSetting,
} from '../fast-path-settings.js';
import {
  InvalidSessionPrWatchConfigError,
  resolveSessionPrWatchConfig,
  type SessionPrWatchConfig,
} from './pr-watch-config.js';

export interface SessionPrWatchConfigSnapshot {
  config: SessionPrWatchConfig;
  signature: string;
  changed: boolean;
}

export interface SessionPrWatchConfigReloader {
  getCurrent(): SessionPrWatchConfigSnapshot;
}

export interface SessionPrWatchConfigReloaderOptions {
  /** Boot-validated initial config (keeps startup fail-fast contract intact). */
  initialConfig: SessionPrWatchConfig;
  /** Daemon launch environment for `QWEN_SESSION_PR_WATCH_*` overrides. */
  env: Readonly<Record<string, string | undefined>>;
  /**
   * Optional user-scope `settings.json` path override (primarily for tests).
   * When omitted, watches operator scopes (`system-defaults`, user, `system`)
   * and never reads workspace settings.
   */
  settingsPath?: string;
  systemDefaultsPath?: string;
  systemSettingsPath?: string;
  log?: (message: string) => void;
}

/**
 * Deterministic fingerprint of a resolved `SessionPrWatchConfig` so callers
 * can detect changes to `events`, `wakeDormant`, `actions`, or `explicit`.
 */
export function sessionPrWatchConfigSignature(
  config: SessionPrWatchConfig,
): string {
  const events = [...config.events].sort();
  const actions =
    config.actions === undefined
      ? null
      : [...config.actions.entries()].sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify({
    explicit: config.explicit,
    wakeDormant: config.wakeDormant,
    events,
    actions,
  });
}

function statSignature(filePath: string): { sig: string; error?: string } {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) {
      return {
        sig: `nonfile:${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`,
        error: 'not a file',
      };
    }
    return { sig: `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}` };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { sig: 'missing' };
    }
    return {
      sig: `err:${code ?? 'unknown'}`,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readRawSessionPrWatchFromFile(
  filePath: string,
): { ok: true; value: unknown } | { ok: false; reason: string } {
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: true, value: undefined };
    }
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const stripped = stripJsonComments(stripUtf8Bom(rawText)).trim();
  if (stripped === '') {
    return { ok: false, reason: 'settings file is empty' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch (error) {
    return {
      ok: false,
      reason: `invalid JSON (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, reason: 'settings root must be a JSON object' };
  }
  const serve = parsed['serve'];
  if (serve === undefined) return { ok: true, value: undefined };
  if (!isPlainObject(serve)) {
    return { ok: false, reason: 'serve setting must be a JSON object' };
  }
  return { ok: true, value: serve['sessionPrWatch'] };
}

/**
 * Lightweight stat-cached runtime reloader for operator `serve.sessionPrWatch`.
 *
 * Uses an `ino:mtimeMs:ctimeMs:size` stat key per file to skip disk reads when
 * unchanged (`ino` catches atomic-rename saves, `ctimeMs` catches same-size
 * in-place edits). On any parse error, unreadable file, or
 * `InvalidSessionPrWatchConfigError`, logs a warning and preserves the last
 * valid configuration so a mid-edit save never crashes the daemon or silently
 * disables PR watching.
 */
export function createSessionPrWatchConfigReloader(
  options: SessionPrWatchConfigReloaderOptions,
): SessionPrWatchConfigReloader {
  const log = options.log ?? (() => {});
  const paths: string[] =
    options.settingsPath !== undefined
      ? [
          ...(options.systemDefaultsPath ? [options.systemDefaultsPath] : []),
          options.settingsPath,
          ...(options.systemSettingsPath ? [options.systemSettingsPath] : []),
        ]
      : [
          options.systemDefaultsPath ?? getSystemDefaultsPath(),
          path.join(getGlobalQwenDirLite(), 'settings.json'),
          options.systemSettingsPath ?? getSystemSettingsPath(),
        ];

  const computeStats = (): {
    combinedSig: string;
    statError?: { filePath: string; error: string };
  } => {
    const parts: string[] = [];
    let statError: { filePath: string; error: string } | undefined;
    for (const filePath of paths) {
      const result = statSignature(filePath);
      parts.push(result.sig);
      if (result.error !== undefined && statError === undefined) {
        statError = { filePath, error: result.error };
      }
    }
    return { combinedSig: parts.join('\0'), statError };
  };

  let currentConfig: SessionPrWatchConfig = options.initialConfig;
  let currentSignature = sessionPrWatchConfigSignature(currentConfig);
  let lastObservedSig = computeStats().combinedSig;

  return {
    getCurrent(): SessionPrWatchConfigSnapshot {
      const { combinedSig, statError } = computeStats();
      if (combinedSig === lastObservedSig) {
        return {
          config: currentConfig,
          signature: currentSignature,
          changed: false,
        };
      }
      lastObservedSig = combinedSig;

      if (statError !== undefined) {
        log(
          `PR watch config hot reload: cannot stat ${statError.filePath} (${statError.error}); keeping previous valid configuration`,
        );
        return {
          config: currentConfig,
          signature: currentSignature,
          changed: false,
        };
      }

      let mergedRaw: Record<string, unknown> | undefined = undefined;
      for (const filePath of paths) {
        const read = readRawSessionPrWatchFromFile(filePath);
        if (!read.ok) {
          log(
            `PR watch config hot reload: failed to read ${filePath} (${read.reason}); keeping previous valid configuration`,
          );
          return {
            config: currentConfig,
            signature: currentSignature,
            changed: false,
          };
        }
        if (read.value !== undefined) {
          if (!isPlainObject(read.value)) {
            log(
              `PR watch config hot reload: invalid serve.sessionPrWatch in ${filePath} (expected an object); keeping previous valid configuration`,
            );
            return {
              config: currentConfig,
              signature: currentSignature,
              changed: false,
            };
          }
          mergedRaw = mergeSessionPrWatchSetting(
            mergedRaw,
            read.value,
          ) as Record<string, unknown>;
        }
      }

      let resolvedRaw: unknown = mergedRaw;
      if (resolvedRaw !== undefined && isPlainObject(resolvedRaw)) {
        if (
          resolvedRaw['events'] !== undefined &&
          !Array.isArray(resolvedRaw['events'])
        ) {
          log(
            'PR watch config hot reload: invalid serve.sessionPrWatch.events (expected an array); keeping previous valid configuration',
          );
          return {
            config: currentConfig,
            signature: currentSignature,
            changed: false,
          };
        }
        try {
          resolvedRaw = resolveEnvVarsInObject(
            resolvedRaw,
            getHomeEnvFallbackVarsFastPath(),
          );
        } catch (error) {
          log(
            `PR watch config hot reload: failed to resolve environment variables (${error instanceof Error ? error.message : String(error)}); keeping previous valid configuration`,
          );
          return {
            config: currentConfig,
            signature: currentSignature,
            changed: false,
          };
        }
      }

      let nextConfig: SessionPrWatchConfig;
      try {
        nextConfig = resolveSessionPrWatchConfig(resolvedRaw, options.env, log);
      } catch (error) {
        const detail =
          error instanceof InvalidSessionPrWatchConfigError ||
          error instanceof Error
            ? error.message
            : String(error);
        log(
          `PR watch config hot reload: invalid serve.sessionPrWatch (${detail}); keeping previous valid configuration`,
        );
        return {
          config: currentConfig,
          signature: currentSignature,
          changed: false,
        };
      }

      const nextSignature = sessionPrWatchConfigSignature(nextConfig);
      if (nextSignature === currentSignature) {
        return {
          config: currentConfig,
          signature: currentSignature,
          changed: false,
        };
      }
      currentConfig = nextConfig;
      currentSignature = nextSignature;
      log(
        `PR watch config hot reload: applied updated serve.sessionPrWatch (events=[${[...nextConfig.events].sort().join(', ')}], wakeDormant=${String(nextConfig.wakeDormant)})`,
      );
      return {
        config: currentConfig,
        signature: currentSignature,
        changed: true,
      };
    },
  };
}
