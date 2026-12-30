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

type Run = Omit<
  Parameters<Parameters<typeof dockerPrIsolation>[0]['verifyAction']>[0],
  'review'
>;

function parseReview(report: string): unknown {
  if (report.trimStart().startsWith('{')) return JSON.parse(report);

  // Message chunks can join introductory prose directly to the opening fence.
  const parts = report.trimEnd().split('```', 4);
  if (parts.length !== 3 || parts[2] !== '' || /[{}]/.test(parts[0])) {
    throw new Error('Invalid review envelope');
  }
  const body = /^json[ \t]*\r?\n([\s\S]*)\n[ \t]*$/i.exec(parts[1]);
  if (!body) throw new Error('Invalid JSON fence');
  return JSON.parse(body[1]);
}

export function checkReview(run: Run, report: string, patch: string) {
  try {
    return validateReview(run, report, patch);
  } catch {
    throw new PrTaskFailure('invalid_report');
  }
}

function validateReview(run: Run, report: string, patch: string) {
  if (
    run.action !== 'review' ||
    run.publish !== false ||
    report.length > 1048576 ||
    !patch.trim()
  )
    throw new Error('Invalid review input');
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
      if (row.startsWith('+++ b/'))
        lines = pending.get(row.slice(6).replace(/\t$/, ''));
    } else if (row.startsWith('@@ ')) {
      header = false;
      if (!lines) continue;
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(row);
      if (!hunk) throw new Error('Invalid hunk');
      line = Number(hunk[1]);
      remaining = Number(hunk[2] ?? 1);
    } else if (remaining && (row.startsWith('+') || row.startsWith(' '))) {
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
    patchSha256: createHash('sha256').update(patch).digest('hex'),
    checked: true,
    report,
    reportSha256: createHash('sha256').update(report).digest('hex'),
  };
}
