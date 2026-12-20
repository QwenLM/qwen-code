/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalToolName, ToolNames } from '../tools/tool-names.js';
import { getToolOutputProvenance } from '../tools/tool-output-size.js';

const reasons = {
  transcript:
    'This run cannot ask for permission to read the session transcript. Continue from the summary or explain which detail is unavailable. Do not retry the transcript lookup.',
  read: 'Repeated file reads returned only unchanged lines already seen at the same positions. Use the earlier evidence or identify the missing information.',
  search:
    'Increasing the search limit returned the same complete matches. Use those matches or change the query.',
  completed:
    'This background sleep has already completed. Use its final status and continue the task instead of polling it again.',
  wait: 'Starting a background sleep returns immediately. The same status keeps coming back. Wait for a meaningful event instead of launching more waits.',
};

type Pattern = keyof typeof reasons;

// Compare local targets without opening a file or broadening the search glob.
// Never resolve a relative model path against the process working directory.
function targetsTranscript(
  name: string,
  args: Record<string, unknown>,
  transcript: string,
): boolean {
  const read = name === ToolNames.READ_FILE;
  if (
    !read &&
    (name !== ToolNames.GREP || args['glob'] !== basename(transcript))
  )
    return false;
  const path = read ? args['file_path'] : args['path'];
  return (
    typeof path === 'string' &&
    isAbsolute(path) &&
    resolve(path) === resolve(read ? transcript : dirname(transcript))
  );
}

type Decision =
  | { action: 'warn' | 'stop'; reason: string }
  | {
      action: 'compact';
      reason: string;
      instructions: string;
      continuation: string;
    };

const WARNING_ROUNDS = 6;
const RECOVERY_ROUNDS = 2;
const POLL_INTERVAL_MS = 10_000;
const READ_WINDOW =
  /^Showing lines (\d+)-(\d+) of (at least )?(\d+) total lines\.\n\n---\n\n/;

type SleepLaunch = {
  id: string;
  path: string;
  command: string;
  description?: string;
};
type WaitStatus =
  | { pattern: 'wait'; output: string; name?: string; args?: object }
  | { pattern: 'completed' };

function sleepStatus(
  sleep: SleepLaunch,
  output: string,
  quick: boolean,
): WaitStatus | undefined {
  try {
    const status = JSON.parse(output) as Record<string, unknown> | null;
    if (status?.['id'] !== sleep.id || status['command'] !== sleep.command)
      return;
    if (status['status'] === 'completed') return { pattern: 'completed' };
    if (!quick || status['status'] !== 'running') return;
    // Only the launcher's own label can change without indicating progress.
    if (status['description'] === sleep.description)
      delete status['description'];
    for (const key of ['id', 'pid', 'toolUseId', 'startTime', 'updatedAt'])
      delete status[key];
    return { pattern: 'wait', output: JSON.stringify(status) };
  } catch {
    return;
  }
}

// Scope evidence to one live conversation turn. A batch earns at most one
// strike, and only when every result supports the same conclusion.
export class StalledToolGuard {
  private readonly files = new Map<string, Map<number, string>>();
  private readonly extents = new Map<
    string,
    { total: number; exact: boolean }
  >();
  private storedChars = 0;
  private search?: { query: object; limit: number; output: string };
  private waitStarted?: number;
  private sleep?: SleepLaunch;
  private lastStatusAt?: number;
  private status?: WaitStatus;
  private pattern?: Pattern;
  private rounds = 0;

  constructor(private readonly isCompleted?: (sleep: SleepLaunch) => boolean) {}

  reset(): void {
    this.sleep = undefined;
    this.resetProgress();
  }

  private resetProgress(): void {
    this.files.clear();
    this.extents.clear();
    this.storedChars = 0;
    this.search = undefined;
    this.status = undefined;
    this.waitStarted = undefined;
    this.lastStatusAt = undefined;
    this.pattern = undefined;
    this.rounds = 0;
  }

  observe(
    last: Content | undefined,
    pending: Content,
    transcriptPath?: string,
    toolResultsOnly = false,
  ): Decision | undefined {
    const calls = last?.parts?.flatMap((p) => p.functionCall ?? []) ?? [];
    const allParts = pending.parts ?? [];
    // Only exclude context the runtime added to a pure tool-result turn.
    // Keep every part in the actual request, including the warning below.
    const parts =
      transcriptPath && toolResultsOnly
        ? allParts.filter((part) => part.functionResponse)
        : allParts;
    if (
      last?.role !== 'model' ||
      !calls.length ||
      calls.length !== parts.length
    ) {
      this.reset();
      return;
    }
    const byId = new Map(calls.map((call) => [call.id, call]));
    // Classify the whole round before processing any single result. A mixed
    // batch or an explicit refusal breaks the streak, in either result order.
    if (transcriptPath) {
      for (const part of parts) {
        const result = part.functionResponse;
        const call = byId.get(result?.id);
        const source = getToolOutputProvenance(part);
        if (
          !result?.id ||
          !call?.name ||
          call.name !== result.name ||
          result.parts?.length ||
          result.response?.['error'] === undefined ||
          !source?.approvalRequired ||
          source.toolType !== 'native' ||
          source.callId !== result.id ||
          !targetsTranscript(
            canonicalToolName(call.name),
            call.args ?? {},
            transcriptPath,
          )
        ) {
          this.reset();
          return;
        }
        byId.delete(result.id);
      }
      if (this.pattern !== 'transcript') this.reset();
      return this.advance('transcript', pending);
    }
    // Narration breaks the ordinary streak, but a narrated launch still
    // identifies a running job whose polls must not count as file rereads.
    const hasText = last.parts?.some((p) => !p.thought && p.text?.trim());
    if (hasText) this.resetProgress();
    const results: Array<Pattern | undefined> = [];
    for (const part of parts) {
      const result = part.functionResponse;
      const call = byId.get(result?.id);
      if (
        !result?.id ||
        !call?.name ||
        call.name !== result.name ||
        result.response?.['error'] !== undefined ||
        result.parts?.length
      ) {
        this.reset();
        return;
      }
      byId.delete(result.id);
      const name = canonicalToolName(call.name);
      const args = call.args ?? {};
      const output = result.response?.['output'];
      if (typeof output !== 'string' || !output || output.length > 256_000) {
        this.reset();
        return;
      }
      const now = Date.now();
      const started = this.waitStarted;
      this.waitStarted = undefined;
      const sleep =
        name === ToolNames.READ_FILE && args['file_path'] === this.sleep?.path
          ? this.sleep
          : undefined;
      if (!sleep && this.status?.pattern === 'completed')
        this.status = undefined;
      if (
        parts.length === 1 &&
        ((name === ToolNames.SHELL &&
          args['is_background'] === true &&
          /^sleep\s+\d+[smh]?\s*$/.test(String(args['command'])) &&
          output.startsWith('Background shell started.')) ||
          /(?:^|__)start_background_wait$/.test(name))
      ) {
        if (
          started !== undefined ||
          (this.lastStatusAt !== undefined &&
            now - this.lastStatusAt >= POLL_INTERVAL_MS)
        )
          this.reset();
        // The launch belongs to the wait sequence, so it only ends a streak
        // that is counting some other operation.
        if (this.pattern !== 'wait') {
          this.pattern = undefined;
          this.rounds = 0;
        }
        this.waitStarted = hasText ? undefined : now;
        const id = /^id: ([^\r\n]+)/m.exec(output)?.[1];
        const path = /^status file: ([^\r\n]+)/m.exec(output)?.[1];
        const description = args['description'];
        this.sleep =
          name === ToolNames.SHELL && id && path
            ? {
                id,
                path,
                command: String(args['command']).trim(),
                description:
                  typeof description === 'string'
                    ? description.trim()
                    : undefined,
              }
            : undefined;
        return;
      }
      if (hasText) return;
      // A shell command prints the same thing while its side effects advance,
      // so only a tool that reports status gives evidence here.
      const quick = started !== undefined && now - started < POLL_INTERVAL_MS;
      if (
        sleep ||
        (quick &&
          /(?:^|__)(?:get_status|check_status|check_progress)$/.test(name))
      ) {
        let next: WaitStatus | undefined;
        let unchanged = true;
        if (!sleep) {
          next = { pattern: 'wait', name, args, output };
        } else if (parts.length === 1) {
          const source = getToolOutputProvenance(part);
          // A requested line range is marked truncated by read_file. Only
          // the registry can confirm completion from a partial snapshot.
          if (
            READ_WINDOW.test(output) &&
            source?.budgetSource === undefined &&
            this.isCompleted?.(sleep)
          ) {
            next = { pattern: 'completed' };
          } else if (!source?.truncated) {
            next =
              this.status?.pattern === 'completed' &&
              output.startsWith('Wasted call — file ') &&
              output.includes(
                'unchanged since it was last read in this conversation.',
              )
                ? this.status
                : sleepStatus(sleep, output, quick);
          }
          if (next?.pattern === 'completed' && next !== this.status) {
            unchanged = this.read(
              sleep.path,
              Number(args['offset'] ?? 0),
              output,
            );
          }
        }
        const paced =
          sleep &&
          this.lastStatusAt !== undefined &&
          now - this.lastStatusAt >= POLL_INTERVAL_MS;
        results.push(
          unchanged && !paced && next && isDeepStrictEqual(this.status, next)
            ? next.pattern
            : undefined,
        );
        this.lastStatusAt = next ? now : undefined;
        this.status = next;
      } else if (
        name === ToolNames.READ_FILE &&
        typeof args['file_path'] === 'string' &&
        !args['pages']
      ) {
        results.push(
          this.read(args['file_path'], Number(args['offset'] ?? 0), output)
            ? 'read'
            : undefined,
        );
      } else if (name === ToolNames.GREP) {
        const { limit, ...query } = args;
        const prior = this.search;
        this.search =
          typeof limit === 'number' &&
          !getToolOutputProvenance(part)?.truncated &&
          /^Found \d+ match(?:es)? for pattern /.test(output) &&
          !/lines? truncated\]|Search did not complete/.test(output)
            ? { query, limit, output }
            : undefined;
        results.push(
          prior &&
            this.search &&
            this.search.limit > prior.limit &&
            prior.output === output &&
            isDeepStrictEqual(prior.query, query)
            ? 'search'
            : undefined,
        );
      } else {
        this.reset();
        return;
      }
    }
    const pattern = results[0];
    if (!pattern || !results.every((p) => p === pattern)) {
      this.rounds = 0;
      this.pattern = undefined;
      return;
    }
    return this.advance(pattern, pending);
  }

  private advance(pattern: Pattern, pending: Content): Decision | undefined {
    this.rounds = this.pattern === pattern ? this.rounds + 1 : 1;
    this.pattern = pattern;
    const reason = reasons[pattern];
    if (this.rounds === (pattern === 'transcript' ? 1 : WARNING_ROUNDS)) {
      pending.parts = [
        ...(pending.parts ?? []),
        {
          text: `<system-reminder>Tool calls are making no progress. ${reason}</system-reminder>`,
        },
      ];
      return { action: 'warn', reason };
    }
    // Another summary cannot supply missing permission.
    if (pattern === 'transcript')
      return this.rounds >= 3 ? { action: 'stop', reason } : undefined;
    if (this.rounds === WARNING_ROUNDS + RECOVERY_ROUNDS) {
      // Summarizing takes far longer than the polling gap, so forgetting the
      // last check keeps recovery latency from clearing the escalation.
      this.lastStatusAt = undefined;
      return {
        action: 'compact',
        reason,
        instructions: `Preserve the original task, latest useful results and remaining blocker. Record why this sequence stalled. ${reason}`,
        continuation: `<system-reminder>Automatic compaction interrupted a stalled tool sequence. ${reason} Answer from the summary, change approach or explain the blocker.</system-reminder>`,
      };
    }
    if (this.rounds >= WARNING_ROUNDS + 2 * RECOVERY_ROUNDS)
      return { action: 'stop', reason };
    return;
  }

  private read(path: string, offset: number, output: string): boolean {
    const header = READ_WINDOW.exec(output);
    if (!header && (offset !== 0 || output.startsWith('Wasted call')))
      return false;
    const lines = output.slice(header?.[0].length ?? 0).split('\n');
    if (
      header &&
      (Number(header[1]) !== offset + 1 ||
        Number(header[2]) !== offset + lines.length)
    )
      return false;
    const seen = this.files.get(path) ?? new Map<number, string>();
    // Streaming reads stop at the window end. Two lower bounds can differ
    // without the file changing, so only incompatible counts prove a resize.
    const total = header ? Number(header[4]) : lines.length;
    const exact = !header?.[3];
    const prior = this.extents.get(path);
    if (
      prior &&
      ((prior.exact && total > prior.total) || (exact && total < prior.total))
    )
      seen.clear();
    if (!prior || exact || total > prior.total)
      this.extents.set(path, { total, exact });
    const repeated = lines.every((line, i) => seen.get(offset + i) === line);
    if (repeated) return true;
    // A changed line invalidates earlier coverage for this file.
    if (
      lines.some(
        (line, i) => seen.has(offset + i) && seen.get(offset + i) !== line,
      )
    )
      seen.clear();
    this.storedChars += output.length + path.length + lines.length * 64;
    if (this.storedChars > 2_000_000) {
      // The bound covers stored lines only. Dropping the job identity here
      // would leave paced completed reads without their exemption.
      this.resetProgress();
      return false;
    }
    lines.forEach((line, i) => seen.set(offset + i, line));
    this.files.set(path, seen);
    return false;
  }
}
