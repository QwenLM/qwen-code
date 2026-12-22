/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import https from 'node:https';
import type { FullConfig } from '@playwright/test';

const ENTRY_PATHS = ['/main.tsx', '/App.tsx'] as const;
const STATIC_IMPORT_RE = /(?:from\s+|import\s+)["'](\/[^"']+)["']/g;
const VITE_MODULE_PATH_RE =
  /^(?:\/@fs\/|\/@id\/|\/node_modules\/|\/.+\.(?:[cm]?[jt]sx?|css|scss|less|json)(?:\?|$))/;
const WARMUP_CONCURRENCY = 16;
const MAX_WARMUP_MODULES = 2_000;
const WARMUP_DEADLINE_MS = 45_000;

interface ModuleFetchResult {
  status: number;
  contentType: string;
  body: string;
}

function fetchModule(
  origin: string,
  path: string,
  timeoutMs: number,
  collectBody: boolean,
): Promise<ModuleFetchResult> {
  if (timeoutMs <= 0) {
    return Promise.resolve({ status: 0, contentType: '', body: '' });
  }
  let parsed: URL;
  try {
    parsed = new URL(path, origin);
  } catch {
    return Promise.resolve({ status: 0, contentType: '', body: '' });
  }
  if (parsed.origin !== origin) {
    return Promise.resolve({ status: 0, contentType: '', body: '' });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: ModuleFetchResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(parsed, (res) => {
      const status = res.statusCode ?? 0;
      const contentType = String(
        res.headers['content-type'] ?? '',
      ).toLowerCase();
      const shouldRead =
        collectBody && status === 200 && contentType.includes('javascript');
      if (!shouldRead) {
        res.resume();
        res.once('end', () => finish({ status, contentType, body: '' }));
        res.once('close', () => finish({ status, contentType, body: '' }));
        res.once('error', () =>
          finish({ status: 0, contentType: '', body: '' }),
        );
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.once('end', () =>
        finish({
          status,
          contentType,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      );
      res.once('close', () => finish({ status: 0, contentType: '', body: '' }));
      res.once('error', () => finish({ status: 0, contentType: '', body: '' }));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish({ status: 0, contentType: '', body: '' });
    });
    req.once('error', () => finish({ status: 0, contentType: '', body: '' }));
  });
}

// Pre-warm Vite's transform and dep-optimization cache across the static boot
// graph before workers start so the first tests in each shard do not spend
// ~20–25 s of their 60 s per-test timeout on cold compilation. Uses node:http
// directly so proxy env vars cannot hijack loopback requests, and exits
// immediately when pointed at a pre-built preview server.
export default async function globalSetup(config: FullConfig): Promise<void> {
  const baseURL = config.projects.find((project) => project.use?.baseURL)?.use
    ?.baseURL;
  if (!baseURL) return;
  const origin = new URL(baseURL).origin;
  const deadline = Date.now() + WARMUP_DEADLINE_MS;
  const seen = new Set<string>(ENTRY_PATHS);
  let frontier: string[] = [...ENTRY_PATHS];

  while (frontier.length > 0 && Date.now() < deadline) {
    const nextFrontier: string[] = [];
    let cursor = 0;
    const workerCount = Math.min(WARMUP_CONCURRENCY, frontier.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < frontier.length && Date.now() < deadline) {
          const path = frontier[cursor++]!;
          // Vite's root is `client/`, so optimized deps resolve outside root as
          // `/@fs/<abs>/.../node_modules/.vite/deps/...` rather than a bare
          // `/node_modules/.vite/` prefix.
          const crawl = !path.includes('/node_modules/.vite/');
          const result = await fetchModule(
            origin,
            path,
            deadline - Date.now(),
            crawl,
          );
          if (!crawl || !result.body) continue;
          for (const match of result.body.matchAll(STATIC_IMPORT_RE)) {
            const nextPath = match[1];
            if (
              !nextPath ||
              nextPath.startsWith('//') ||
              nextPath.startsWith('/@vite/') ||
              !VITE_MODULE_PATH_RE.test(nextPath) ||
              seen.has(nextPath) ||
              seen.size >= MAX_WARMUP_MODULES
            ) {
              continue;
            }
            seen.add(nextPath);
            nextFrontier.push(nextPath);
          }
        }
      }),
    );
    frontier = nextFrontier;
  }
}
