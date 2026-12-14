/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Shared scaffolding for the batched `github-prs` observation suites. Topic
 * files keep their own GraphQL node fixtures because those shapes differ per
 * topic; the stub contract, argv parsing and URL builders live here so a
 * change to any of them lands once instead of in every suite.
 */

export type GhExecCallback = (
  err: Error | null,
  stdout: string,
  stderr: string,
) => void;

export function makeGhBatchTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Put an executable `gh` on PATH so the wrappers resolve a real binary. */
export function fakeGhOnPath(dir: string): Record<string, string> {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 0\n', {
    mode: 0o755,
  });
  return { PATH: bin };
}

/**
 * Read one `-f key=value` field from a gh argv. Matching the flag pair rather
 * than a bare `key=` element keeps a positional argument from being mistaken
 * for a field.
 */
export function getFieldArg(
  args: readonly string[],
  key: string,
): string | undefined {
  for (let i = 0; i < args.length - 1; i += 1) {
    const flag = args[i];
    const next = args[i + 1];
    if (
      (flag === '-f' || flag === '-F') &&
      next !== undefined &&
      next.startsWith(`${key}=`)
    ) {
      return next.slice(key.length + 1);
    }
  }
  return undefined;
}

export function extractAliasedNumbers(query: string): Array<[string, number]> {
  const matches: Array<[string, number]> = [];
  for (const m of query.matchAll(
    /\b(pr\d+):\s*pullRequest\(number:\s*(\d+)\)/g,
  )) {
    matches.push([m[1]!, Number(m[2]!)]);
  }
  return matches;
}

export function graphqlOk(repoObj: Record<string, unknown>): string {
  return JSON.stringify({ data: { repository: repoObj } });
}

export function batchPrUrls(
  count: number,
  base = 'https://github.com/o/r/pull/',
): string[] {
  return Array.from({ length: count }, (_, i) => `${base}${i + 1}`);
}

export function emptyCommentNode(): Record<string, unknown> {
  return {
    comments: { nodes: [] },
    reviews: { nodes: [] },
    latestOpinionatedReviews: { nodes: [] },
    reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] },
  };
}
