/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { dockerPrIsolation } from './github-pr-isolation.js';
import { PrTaskFailure } from './github-pr-store.js';

export async function collectReview(
  bridge: WorkspaceRuntime['bridge'],
  sessionId: string,
  promptId: string,
  signal: AbortSignal,
) {
  let report = '';
  const lastEventId = bridge.getSessionLastEventId(sessionId);
  for await (const event of bridge.subscribeEvents(sessionId, {
    lastEventId,
    signal,
  })) {
    if (event.type === 'session_closed') break;
    const data = event.data as Record<string, unknown> | undefined;
    if ((event.promptId ?? data?.['promptId']) !== promptId) continue;
    if (event.type === 'turn_complete') return report;
    if (event.type === 'turn_error') break;
    if (event.type !== 'session_update') continue;
    const update = (data?.['update'] ?? data) as
      | Record<string, unknown>
      | undefined;
    if (update?.['sessionUpdate'] !== 'agent_message_chunk') continue;
    const text = (update['content'] as { text?: unknown } | undefined)?.text;
    if (typeof text === 'string') report += text;
    if (report.length > 1048576) break;
  }
  throw new Error('Incomplete review output');
}

type VerifyRequest = Parameters<
  Parameters<typeof dockerPrIsolation>[0]['verifyAction']
>[0];
type Run = Omit<VerifyRequest, 'review'> & {
  review?: VerifyRequest['review'];
};

const REVIEW_KEYS = ['headSha', 'baseSha', 'verdict', 'summary', 'findings'];

function isReviewReport(value: unknown) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    REVIEW_KEYS.every((key) => key in value)
  );
}

function containsReviewReport(text: string): boolean {
  let budget = text.length * 32 + 1024;
  for (
    let start = text.indexOf('{');
    start !== -1;
    start = text.indexOf('{', start + 1)
  ) {
    let next = start + 1;
    while (next < text.length && /[ \t\r\n]/.test(text[next]!)) next++;
    if (text[next] !== '"') continue;
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      if (--budget < 0) throw new Error('Invalid review envelope');
      const char = text[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') {
        quoted = true;
      } else if (char === '{') {
        depth++;
      } else if (char === '}' && --depth === 0) {
        try {
          if (isReviewReport(JSON.parse(text.slice(start, i + 1)))) {
            return true;
          }
        } catch {
          // Not valid JSON.
        }
        break;
      }
    }
  }
  return false;
}

function parseReview(report: string): unknown {
  if (report.trimStart().startsWith('{')) {
    try {
      return JSON.parse(report.trimStart());
    } catch {
      // Leading prose may start with a brace placeholder before a fence.
    }
  }

  const trimmed = report.trimEnd();
  const close = /\r?\n[ \t]*```$/.exec(trimmed);
  if (!close) throw new Error('Invalid JSON fence');
  const bodyEnd = close.index;
  const fence = /```[ \t]*json[ \t]*\r?\n/gi;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(trimmed))) {
    if (match.index >= bodyEnd) break;
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        trimmed.slice(match.index + match[0].length, bodyEnd),
      );
    } catch {
      continue;
    }
    if (containsReviewReport(trimmed.slice(0, match.index))) {
      throw new Error('Invalid review envelope');
    }
    return parsed;
  }
  throw new Error('Invalid JSON fence');
}

export function checkReview(
  run: Run,
  report: string,
  patch: string,
  patchSha256?: string,
) {
  try {
    return validateReview(run, report, patch, patchSha256);
  } catch {
    throw new PrTaskFailure('invalid_report');
  }
}

function unquoteGitPath(header: string): string | undefined {
  let path = header.replace(/\t$/, '');
  if (path.startsWith('"')) {
    if (path.length < 2 || !path.endsWith('"')) return undefined;
    let decoded = '';
    for (let i = 1; i < path.length - 1; i++) {
      const char = path[i]!;
      if (char !== '\\') {
        decoded += char;
        continue;
      }
      const next = path[++i];
      if (next === undefined) return undefined;
      const escapes: Record<string, string> = {
        a: '\x07',
        b: '\b',
        t: '\t',
        n: '\n',
        v: '\v',
        f: '\f',
        r: '\r',
        '"': '"',
        '\\': '\\',
      };
      if (next in escapes) {
        decoded += escapes[next];
      } else if (/[0-7]/.test(next)) {
        let octal = next;
        while (
          octal.length < 3 &&
          path[i + 1] !== undefined &&
          /[0-7]/.test(path[i + 1]!)
        ) {
          octal += path[++i];
        }
        decoded += String.fromCharCode(Number.parseInt(octal, 8));
      } else {
        return undefined;
      }
    }
    path = decoded;
  }
  return path.startsWith('b/') ? path.slice(2) : undefined;
}

function validateReview(
  run: Run,
  report: string,
  patch: string,
  pinnedPatchSha256?: string,
) {
  if (
    run.action !== 'review' ||
    run.publish !== false ||
    report.length > 1048576 ||
    !patch.trim()
  )
    throw new Error('Invalid review input');
  const patchSha256 = pinnedPatchSha256 ?? run.review?.patchSha256;
  if (patchSha256 !== undefined && !/^[0-9a-f]{64}$/.test(patchSha256))
    throw new Error('Invalid pinned patch hash');
  const parsed = z
    .object({
      headSha: z.literal(run.headSha),
      baseSha: z.literal(run.baseSha),
      verdict: z.enum(['clean', 'findings']),
      summary: z.string().trim().min(1),
      findings: z
        .array(
          z
            .object({
              path: z.string().min(1),
              line: z.number().int().positive(),
              message: z.string().trim().min(1),
            })
            .strict(),
        )
        .max(100),
    })
    .strict()
    .parse(parseReview(report));
  if ((parsed.verdict === 'clean') !== (parsed.findings.length === 0))
    throw new Error('Inconsistent review verdict');
  const pending = new Map<string, Set<number>>();
  for (const { path, line } of parsed.findings) {
    const lines = pending.get(path) ?? new Set<number>();
    lines.add(line);
    pending.set(path, lines);
  }
  let lines: Set<number> | undefined;
  let header = false;
  let line = 0;
  let remaining = 0;
  for (const row of patch.split('\n')) {
    if (row.startsWith('diff --git ')) {
      lines = undefined;
      header = true;
      remaining = 0;
    } else if (header && row.startsWith('+++ ')) {
      header = false;
      const path = unquoteGitPath(row.slice(4));
      if (path !== undefined) lines = pending.get(path);
    } else if (row.startsWith('@@ ')) {
      header = false;
      if (!lines) continue;
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(row);
      if (!hunk) throw new Error('Invalid hunk');
      line = Number(hunk[1]);
      remaining = Number(hunk[2] ?? 1);
    } else if (
      remaining &&
      (row.startsWith('+') || row.startsWith(' ') || row === '')
    ) {
      if (row.startsWith('+')) lines?.delete(line);
      line++;
      remaining--;
    }
  }
  for (const unmatched of pending.values()) {
    if (unmatched.size) throw new Error('Finding outside changed lines');
  }
  const {
    action,
    repository,
    prNumber,
    sessionId,
    modelServiceId,
    headSha,
    baseSha,
  } = run;
  return {
    action,
    repository,
    prNumber,
    sessionId,
    modelServiceId,
    headSha,
    baseSha,
    baseRefName: run.baseRefName,
    baseRefOid: run.baseRefOid,
    patchSha256:
      patchSha256 ?? createHash('sha256').update(patch).digest('hex'),
    checked: true,
    report,
    reportSha256: createHash('sha256').update(report).digest('hex'),
  };
}
