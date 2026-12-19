/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, RequestHandler } from 'express';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import {
  DEFAULT_STORAGE_INVENTORY_MAX_DURATION_MS,
  DEFAULT_STORAGE_INVENTORY_TOP_N,
  type DaemonStorageInventory,
} from '../daemon-storage-inventory.js';

const MAX_TOP_N = 100;
const MAX_DURATION_MS = 60_000;
const ALLOWED_QUERY_KEYS = new Set(['topN', 'maxDurationMs']);

export interface DaemonStorageInventoryRouteDeps {
  runtimeToken?: string;
  collectInventory: (options: {
    topN: number;
    maxDurationMs: number;
    signal: AbortSignal;
  }) => Promise<DaemonStorageInventory>;
}

type ParsedInventoryQuery =
  | { ok: true; topN: number; maxDurationMs: number }
  | { ok: false; error: string };

function parseBoundedInteger(
  value: unknown,
  name: string,
  fallback: number,
  max: number,
): { ok: true; value: number } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    return { ok: false, error: `${name} must be a positive integer` };
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    return {
      ok: false,
      error: `${name} must be an integer between 1 and ${max}`,
    };
  }
  return { ok: true, value: parsed };
}

function parseInventoryQuery(
  query: Record<string, unknown>,
): ParsedInventoryQuery {
  for (const key of Object.keys(query)) {
    if (!ALLOWED_QUERY_KEYS.has(key)) {
      return {
        ok: false,
        error: `Unknown storage inventory query parameter: ${key}`,
      };
    }
  }
  const topN = parseBoundedInteger(
    query['topN'],
    'topN',
    DEFAULT_STORAGE_INVENTORY_TOP_N,
    MAX_TOP_N,
  );
  if (!topN.ok) return topN;
  const maxDurationMs = parseBoundedInteger(
    query['maxDurationMs'],
    'maxDurationMs',
    DEFAULT_STORAGE_INVENTORY_MAX_DURATION_MS,
    MAX_DURATION_MS,
  );
  if (!maxDurationMs.ok) return maxDurationMs;
  return {
    ok: true,
    topN: topN.value,
    maxDurationMs: maxDurationMs.value,
  };
}

/**
 * Registers the read-only daemon storage inventory route:
 * - `GET /daemon/storage/inventory`: bounded inventory of reclaimable storage.
 *
 * Ownership: process-global (scans global `~/.qwen` storage and all registered
 * workspaces). Restricted to the primary listener and runtime credential.
 */
export function registerDaemonStorageInventoryRoute(
  app: Application,
  deps: DaemonStorageInventoryRouteDeps,
): void {
  const canControl = createPrimaryRuntimeCredentialGate(deps.runtimeToken);

  const primaryOnly: RequestHandler = (req, res, next) => {
    if (canControl(req)) {
      next();
      return;
    }
    res.status(403).json({
      error:
        'Daemon storage inventory requires the primary daemon connection and runtime credential',
      code: 'storage_inventory_connection_unsupported',
    });
  };

  app.get('/daemon/storage/inventory', primaryOnly, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const parsed = parseInventoryQuery(req.query as Record<string, unknown>);
    if (!parsed.ok) {
      res.status(400).json({
        error: parsed.error,
        code: 'invalid_storage_inventory_query',
      });
      return;
    }

    const abortController = new AbortController();
    const abortIfDisconnected = () => {
      if (!res.writableEnded) abortController.abort();
    };
    res.on('close', abortIfDisconnected);
    try {
      const inventory = await deps.collectInventory({
        topN: parsed.topN,
        maxDurationMs: parsed.maxDurationMs,
        signal: abortController.signal,
      });
      if (res.writableEnded || res.destroyed) return;
      res.status(200).json(inventory);
    } catch (error) {
      if (res.writableEnded || res.destroyed) return;
      writeStderrLine(
        `qwen serve: /daemon/storage/inventory failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      res.status(500).json({
        error: 'Daemon storage inventory failed',
        code: 'daemon_storage_inventory_failed',
      });
    } finally {
      res.off('close', abortIfDisconnected);
    }
  });
}
