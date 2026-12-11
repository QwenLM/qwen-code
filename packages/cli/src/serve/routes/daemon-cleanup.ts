/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler } from 'express';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  DAEMON_CLEANUP_CATEGORIES,
  DaemonCleanupInProgressError,
  isDaemonCleanupCategory,
  type DaemonCleanupCategory,
  type DaemonHousekeepingController,
} from '../daemon-housekeeping.js';
import { singleTokenCredentials } from '../local-control/credentials.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';

export interface DaemonCleanupRouteDeps {
  housekeeping: DaemonHousekeepingController;
  runtimeToken?: string;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
}

const ALLOWED_POST_KEYS = new Set(['dryRun', 'categories']);

type ParsedCleanupRequest =
  | { ok: true; dryRun: boolean; categories?: DaemonCleanupCategory[] }
  | { ok: false; error: string };

function parseCleanupRequestBody(body: unknown): ParsedCleanupRequest {
  if (body === undefined) {
    return { ok: true, dryRun: false };
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return {
      ok: false,
      error: 'Cleanup request body must be a JSON object',
    };
  }
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_POST_KEYS.has(key)) {
      return {
        ok: false,
        error: `Unknown cleanup parameter: ${key}`,
      };
    }
  }
  let dryRun = false;
  if (record['dryRun'] !== undefined) {
    if (typeof record['dryRun'] !== 'boolean') {
      return { ok: false, error: 'dryRun must be a boolean' };
    }
    dryRun = record['dryRun'];
  }
  let categories: DaemonCleanupCategory[] | undefined;
  if (record['categories'] !== undefined) {
    if (!Array.isArray(record['categories'])) {
      return { ok: false, error: 'categories must be an array of strings' };
    }
    if (record['categories'].length === 0) {
      return {
        ok: false,
        error: 'categories must not be empty when provided',
      };
    }
    const parsed: DaemonCleanupCategory[] = [];
    for (const item of record['categories']) {
      if (!isDaemonCleanupCategory(item)) {
        return {
          ok: false,
          error: `Unknown cleanup category: ${String(item)}. Valid categories: ${DAEMON_CLEANUP_CATEGORIES.join(', ')}`,
        };
      }
      parsed.push(item);
    }
    categories = parsed;
  }
  return { ok: true, dryRun, ...(categories ? { categories } : {}) };
}

// Express 5 leaves `req.body` undefined when the JSON parser skips a non-JSON
// content type. A request that CARRIES a body but was not parsed must not be
// read as "no parameters" — that would turn an explicit `dryRun: true` sent as
// form-encoded into a real, forced, all-category destructive sweep. Distinguish
// "no body" (a real run) from "body present but unparsed" (reject).
function hasUnparsedBody(req: Request): boolean {
  if (req.body !== undefined) return false;
  const length = req.headers['content-length'];
  const transferEncoding = req.headers['transfer-encoding'];
  return (
    (length !== undefined && length !== '0') || transferEncoding !== undefined
  );
}

/**
 * Registers process-global daemon cleanup control routes:
 * - `GET /daemon/cleanup`: current housekeeping status.
 * - `POST /daemon/cleanup`: runs a manual cleanup pass or dry-run preview.
 *
 * Ownership: process-global (sweeps global `~/.qwen` storage and all registered
 * workspaces). Restricted to the primary listener and runtime credential,
 * matching `/daemon/update`.
 */
export function registerDaemonCleanupRoutes(
  app: Application,
  deps: DaemonCleanupRouteDeps,
): void {
  const credentials = singleTokenCredentials(deps.runtimeToken);
  const canControl = (req: Request): boolean => {
    const listener = listenerIdentityOf(req);
    if (listener.kind !== 'primary') return false;
    if (credentials.isOpen(listener)) return true;
    const header = req.headers.authorization ?? '';
    const separator = header.indexOf(' ');
    return (
      separator > 0 &&
      header.slice(0, separator).toLowerCase() === 'bearer' &&
      credentials.verify(
        header.slice(separator + 1).replace(/^[ \t]+/, ''),
        listener,
      )
    );
  };

  const primaryOnly: RequestHandler = (req, res, next) => {
    if (canControl(req)) {
      next();
      return;
    }
    res.status(403).json({
      error:
        'Daemon cleanup requires the primary daemon connection and runtime credential',
      code: 'cleanup_connection_unsupported',
    });
  };

  app.get('/daemon/cleanup', primaryOnly, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      categories: [...DAEMON_CLEANUP_CATEGORIES],
      housekeeping: deps.housekeeping.getStatus(),
    });
  });

  app.post(
    '/daemon/cleanup',
    deps.mutate({ strict: true }),
    primaryOnly,
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      if (hasUnparsedBody(req)) {
        res.status(415).json({
          error: 'Cleanup request body must be sent as application/json',
          code: 'unsupported_cleanup_media_type',
        });
        return;
      }
      const parsed = parseCleanupRequestBody(req.body);
      if (!parsed.ok) {
        res.status(400).json({
          error: parsed.error,
          code: 'invalid_cleanup_request',
        });
        return;
      }

      try {
        const cleanup = await deps.housekeeping.runCleanup({
          dryRun: parsed.dryRun,
          categories: parsed.categories,
          reason: 'manual',
          force: true,
        });
        res.status(200).json({
          cleanup,
          housekeeping: deps.housekeeping.getStatus(),
        });
      } catch (error) {
        if (error instanceof DaemonCleanupInProgressError) {
          res.status(409).json({
            error: error.message,
            code: error.code,
          });
          return;
        }
        writeStderrLine(
          `qwen serve: /daemon/cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        res.status(500).json({
          error: 'Daemon cleanup failed',
          code: 'daemon_cleanup_failed',
        });
      }
    },
  );
}
