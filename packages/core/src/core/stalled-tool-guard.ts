/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalToolName, ToolNames } from '../tools/tool-names.js';
import {
  getToolOutputProvenance,
  type ShellFailure,
} from '../tools/tool-output-size.js';

export class StalledToolError extends Error {}

const reasons = {
  shellRead:
    'The same read-only shell commands keep returning identical output. Use the earlier results or explain what information is missing.',
  shellUnknown:
    'The same shell command keeps succeeding with identical output. It may have side effects—verify whether repeating it is intended or use the earlier results instead of repeating it.',
  shell:
    'The same shell commands keep failing with the same exit codes. Check for partial effects and address the cause or explain the blocker before retrying.',
  transcript:
    'This run cannot ask for permission to read the session transcript. Continue from the summary or explain which detail is unavailable. Do not retry the transcript lookup.',
  read: 'Repeated file reads returned only unchanged lines already seen at the same positions. Use the earlier evidence or identify the missing information.',
  search:
    'Repeated searches returned no new matches. Use the earlier matches. Incomplete searches do not prove that there are no matches.',
  lookup:
    'Repeated reads and searches returned no new evidence. Use the earlier results or explain what is missing.',
  completed:
    'This background sleep has already completed. Use its final status and continue the task instead of polling it again.',
  wait: 'Starting a background sleep returns immediately. The same status keeps coming back. Wait for a meaningful event instead of launching more waits.',
};

type Pattern = keyof typeof reasons;

type Decision =
  | { action: 'warn'; reason: string }
  | { action: 'stop'; reason: string }
  | {
      action: 'compact';
      reason: string;
      instructions: string;
      continuation: string;
    };

const WARNING_ROUNDS = 6;
const UNKNOWN_SHELL_WARNING_ROUNDS = 9;
const RECOVERY_ROUNDS = 2;
const POLL_INTERVAL_MS = 10_000;
const SEARCH_HISTORY_LIMIT = 32;
const SHELL_FAILURE_CYCLE_LIMIT = 8;
const SHELL_FAILURE_HISTORY_LIMIT =
  SHELL_FAILURE_CYCLE_LIMIT + WARNING_ROUNDS + 2 * RECOVERY_ROUNDS;
const READ_WINDOW =
  /^Showing lines (\d+)-(\d+) of (at least )?(\d+) total lines\.\n\n---\n\n/;
// Both renderers append their notice after their own `---` rule, so only one
// opening on that rule marks a partial result. A matched line can quote that
// text, and grep's `...` mid-line cut already carries a truncated flag.
const PARTIAL_SEARCH =
  /\n---\n ?\[(?:\d+ lines? truncated\] \.\.\.|Search did not complete:[^\]]*\])$/;

function isUnchangedReadPlaceholder(output: string): boolean {
  return (
    !output.includes('\n') &&
    output.startsWith('Wasted call — file ') &&
    output.includes(' unchanged since it was last read in this conversation.')
  );
}

type SleepLaunch = {
  id: string;
  path: string;
  command: string;
  description?: string;
};
type WaitStatus =
  | { pattern: 'wait'; output: string; name?: string; args?: object }
  | { pattern: 'completed' };
type SearchEntry = {
  query: object;
  glob: unknown;
  matched: boolean;
  evidence: string;
};
type ShellRead = {
  commandKey: string;
  key: string;
  at: number;
};
type ShellFailureCandidate = {
  matches: number;
  boundary: number;
};
type ShellFailureRecovery = {
  period: number;
  stage: number;
};
type ShellFailureEntry = {
  index: number;
  failure: ShellFailure;
};

function sameShellFailure(left: ShellFailure, right: ShellFailure): boolean {
  return (
    left.commandKey === right.commandKey && left.exitCode === right.exitCode
  );
}

function shellReadCommandKey(key: string): string {
  const separator = key.indexOf(':');
  return separator >= 0 ? key.slice(0, separator) : key;
}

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

// Compare local tool targets, never change what the permission system sees.
// Do not resolve a parent traversal across a potentially symbolic link.
function localPath(value: string): string;
function localPath(value: unknown): string | undefined;
function localPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  if (!isAbsolute(value) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value))
    return value;
  return resolve(value);
}

function targetsTranscript(
  name: string,
  args: Record<string, unknown>,
  path: string,
): boolean {
  if (name === ToolNames.READ_FILE)
    return localPath(args['file_path']) === path;
  if (name !== ToolNames.GREP) return false;
  const target = localPath(args['path']);
  return (
    (target === dirname(path) && args['glob'] === basename(path)) ||
    (target === path &&
      (args['glob'] === undefined || args['glob'] === basename(path)))
  );
}

// Only the hits are evidence: a limit, a filter or the result header can change
// without making the same matches new information.
function searchEvidence(
  args: Record<string, unknown>,
  output: string,
): SearchEntry | undefined {
  const { limit: _limit, glob, path, ...rest } = args;
  const query = { ...rest, path: localPath(path) };
  const header = /^Found [1-9]\d* match(?:es)? for pattern [^\n]*\n---\n/.exec(
    output,
  );
  if (header) {
    if (output.length === header[0].length || PARTIAL_SEARCH.test(output))
      return undefined;
    // Parallel ripgrep can return identical hits in a different order.
    // Keep the fallback renderer's line numbers attached to their file.
    const body = output.slice(header[0].length);
    const hits = body.startsWith('File: ')
      ? body.split(/\n(?=File: )/)
      : body.split('\n');
    // Avoid retaining up to 32 full tool outputs beyond compaction.
    const evidence = createHash('sha256')
      .update(hits.sort().join('\n'))
      .digest('hex');
    return { query, glob, matched: true, evidence };
  }
  // Never infer absence from a failure, so an incomplete search keeps its own
  // outcome instead of sharing the empty one.
  const outcome = output.startsWith('No matches found for pattern ')
    ? 'empty'
    : output.startsWith('Search did not complete for pattern ')
      ? 'incomplete'
      : undefined;
  return outcome && { query, glob, matched: false, evidence: outcome };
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
  private readonly searches: Array<SearchEntry & { batch: number }> = [];
  private matchedBatch = 0;
  private batch = 0;
  private transcript?: string;
  private readonly shellFailures: ShellFailureEntry[] = [];
  private readonly shellFailureCandidates = Array.from(
    { length: SHELL_FAILURE_CYCLE_LIMIT + 1 },
    (): ShellFailureCandidate => ({ matches: 0, boundary: 0 }),
  );
  private shellFailureIndex = 0;
  private shellFailureLead?: number;
  private shellFailureRecovery?: ShellFailureRecovery;
  private lastShellRead?: ShellRead;
  private previousShellRead?: ShellRead;
  private lastShellUnknown?: { key: string; at: number };
  private waitStarted?: number;
  private sleep?: SleepLaunch;
  private lastStatusAt?: number;
  private lastSearchAt?: number;
  private status?: WaitStatus;
  private pattern?: Pattern;
  private rounds = 0;

  constructor(private readonly isCompleted?: (sleep: SleepLaunch) => boolean) {}

  reset(): void {
    this.sleep = undefined;
    this.resetProgress();
  }

  resumeAfterCompaction(): void {
    // Discount the summary latency, but still allow a paced poll after it.
    const now = Date.now();
    if (this.lastShellRead) {
      this.discountShellReadActiveTime(now - this.lastShellRead.at);
    }
    if (this.lastShellUnknown) {
      this.lastShellUnknown.at = now;
    }
  }

  discountShellReadActiveTime(elapsedMs: number): void {
    if (!this.lastShellRead || !Number.isFinite(elapsedMs) || elapsedMs <= 0) {
      return;
    }
    const shift = Math.min(
      elapsedMs,
      Math.max(0, Date.now() - this.lastShellRead.at),
    );
    if (shift <= 0) return;
    if (this.previousShellRead) {
      this.previousShellRead.at += shift;
    }
    this.lastShellRead.at += shift;
  }

  private resetProgress(): void {
    this.files.clear();
    this.extents.clear();
    this.storedChars = 0;
    this.searches.length = 0;
    this.matchedBatch = 0;
    this.batch = 0;
    this.transcript = undefined;
    this.shellFailures.length = 0;
    for (const candidate of this.shellFailureCandidates) {
      candidate.matches = 0;
      candidate.boundary = 0;
    }
    this.shellFailureIndex = 0;
    this.shellFailureLead = undefined;
    this.shellFailureRecovery = undefined;
    this.lastShellRead = undefined;
    this.previousShellRead = undefined;
    this.lastShellUnknown = undefined;
    this.status = undefined;
    this.waitStarted = undefined;
    this.lastStatusAt = undefined;
    this.lastSearchAt = undefined;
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
    const parts = toolResultsOnly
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
    if (byId.size !== calls.length) {
      this.reset();
      return;
    }
    // A refusal cannot become progress through narration or batching. Check
    // the entire round before touching the streak, even for reordered results.
    if (transcriptPath) {
      const path = localPath(transcriptPath);
      const denied = parts.every((part) => {
        const result = part.functionResponse;
        const call = byId.get(result?.id);
        if (!result?.id || !call?.name || call.name !== result.name)
          return false;
        byId.delete(result.id);
        const source = getToolOutputProvenance(part);
        return (
          !result.parts?.length &&
          result.response?.['error'] !== undefined &&
          source?.approvalRequired &&
          source.toolType === 'native' &&
          source.callId === result.id &&
          targetsTranscript(canonicalToolName(call.name), call.args ?? {}, path)
        );
      });
      if (!denied || path !== this.transcript) this.reset();
      if (!denied) return;
      this.transcript = path;
      return this.escalate('transcript', pending);
    }
    const hasText = last.parts?.some((p) => !p.thought && p.text?.trim());
    this.batch++;
    const now = Date.now();
    const results: Array<Pattern | undefined> = [];
    const searched: Array<{ at: number; entry: SearchEntry }> = [];
    for (const part of parts) {
      const result = part.functionResponse;
      const call = byId.get(result?.id);
      if (
        !result?.id ||
        !call?.name ||
        call.name !== result.name ||
        result.parts?.length
      ) {
        this.reset();
        return;
      }
      byId.delete(result.id);
      const name = canonicalToolName(call.name);
      const source = getToolOutputProvenance(part);
      const nativeSingle =
        parts.length === 1 &&
        source?.toolType === 'native' &&
        source.callId === result.id
          ? source
          : undefined;
      const shell = name === ToolNames.SHELL ? nativeSingle : undefined;
      const shellRead =
        name === ToolNames.SHELL || name === ToolNames.EXEC
          ? nativeSingle
          : undefined;
      if (result.response?.['error'] !== undefined) {
        if (shell?.shellFailure) {
          return this.observeShellFailure(shell.shellFailure, pending);
        }
        this.reset();
        return;
      }
      const args = call.args ?? {};
      const output = result.response?.['output'];
      if (typeof output !== 'string' || output.length > 256_000) {
        this.reset();
        return;
      }
      if (shellRead?.shellReadKey && shellRead.truncated === false) {
        return this.observeShellRead(
          shellRead.shellReadKey,
          now,
          pending,
          shellRead.shellReadDurationMs,
        );
      }
      if (shell?.shellUnknownKey && shell.truncated === false) {
        return this.observeShellUnknown(shell.shellUnknownKey, now, pending);
      }
      if (!output) {
        this.reset();
        return;
      }
      if (this.shellFailures.length || this.lastShellRead) this.reset();
      const started = this.waitStarted;
      this.waitStarted = undefined;
      const file =
        name === ToolNames.READ_FILE ? localPath(args['file_path']) : undefined;
      const sleep = file && file === this.sleep?.path ? this.sleep : undefined;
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
        // Narrated launches still identify the job so ordinary polls stay exempt.
        if (
          hasText ||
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
        const path = localPath(/^status file: ([^\r\n]+)/m.exec(output)?.[1]);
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
      // Describing a reread does not make the returned lines new.
      const ordinaryRead = file && !sleep && !args['pages'];
      if (hasText && !ordinaryRead) {
        this.resetProgress();
        return;
      }
      // Only a status result can establish progress for a background wait.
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
              isUnchangedReadPlaceholder(output)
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
      } else if (ordinaryRead) {
        results.push(
          (!source?.truncated && isUnchangedReadPlaceholder(output)) ||
            this.read(file, Number(args['offset'] ?? 0), output)
            ? 'read'
            : undefined,
        );
      } else if (name === ToolNames.GREP) {
        const entry = source?.truncated
          ? undefined
          : searchEvidence(args, output);
        if (entry) searched.push({ at: results.length, entry });
        results.push(undefined);
      } else {
        this.reset();
        return;
      }
    }
    // One verdict per batch: a positive search belongs to every result in it,
    // so which result the provider returned first cannot decide the streak.
    if (searched.some(({ entry }) => entry.matched))
      this.matchedBatch = this.batch;
    for (const { at, entry } of searched) {
      if (this.repeated(entry, now)) results[at] = 'search';
    }
    if (searched.length) this.lastSearchAt = now;
    // Compare every result with the same history before storing this batch.
    for (const { entry } of searched) {
      this.searches.unshift({ ...entry, batch: this.batch });
      if (this.searches.length > SEARCH_HISTORY_LIMIT) this.searches.pop();
    }
    const first = results[0];
    if (first && results.every((p) => p === first))
      return this.escalate(first, pending);
    if (results.every((p) => p === 'read' || p === 'search'))
      return this.escalate('lookup', pending);
    this.rounds = 0;
    this.pattern = undefined;
    this.lastShellUnknown = undefined;
    return;
  }

  private observeShellUnknown(key: string, now: number, pending: Content) {
    const last = this.lastShellUnknown;
    const paced = last !== undefined && now - last.at >= POLL_INTERVAL_MS;
    const repeated = !paced && last?.key === key;
    if (!repeated) {
      this.reset();
      this.lastShellUnknown = { key, at: now };
      return undefined;
    }
    this.lastShellUnknown = { key, at: now };
    return this.escalate('shellUnknown', pending);
  }

  private observeShellRead(
    key: string,
    now: number,
    pending: Content,
    durationMs = 0,
  ) {
    const commandKey = shellReadCommandKey(key);
    const last = this.lastShellRead;
    const previous = this.previousShellRead;
    if (last !== undefined && Number.isFinite(durationMs) && durationMs > 0) {
      const shift = Math.min(durationMs, Math.max(0, now - last.at));
      if (shift > 0) {
        if (previous) previous.at += shift;
        last.at += shift;
      }
    }
    const paced = last !== undefined && now - last.at >= POLL_INTERVAL_MS;
    const sameCommand = !paced && last?.commandKey === commandKey;
    // A single repeated command has no second slot. Switching from an
    // alternating pair to a one-command repeat starts a fresh streak.
    const repeated = sameCommand
      ? last.key === key
      : !paced && previous?.key === key && now - previous.at < POLL_INTERVAL_MS;
    if (!repeated || (sameCommand && previous)) this.reset();
    this.previousShellRead = paced || sameCommand ? undefined : last;
    this.lastShellRead = { commandKey, key, at: now };
    return repeated ? this.escalate('shellRead', pending) : undefined;
  }

  private observeShellFailure(failure: ShellFailure, pending: Content) {
    if (this.shellFailureRecovery) {
      return this.continueShellFailureRecovery(failure, pending);
    }
    if (!this.shellFailures.length) this.reset();

    const index = this.shellFailureIndex++;
    this.appendShellFailure(index, failure);
    this.advanceShellFailureCandidates(index, failure);
    const cycle = this.selectShellFailureCycle(index);
    this.shellFailureLead = cycle?.period;
    if (!cycle || cycle.matches < WARNING_ROUNDS) return;

    // Candidate evidence can justify intervention, but recovery must still
    // move through warning, compaction and stop in order.
    this.shellFailureRecovery = {
      period: cycle.period,
      stage: WARNING_ROUNDS,
    };
    this.pattern = 'shell';
    this.rounds = WARNING_ROUNDS - 1;
    return this.escalate('shell', pending);
  }

  private continueShellFailureRecovery(
    failure: ShellFailure,
    pending: Content,
  ): Decision | undefined {
    const recovery = this.shellFailureRecovery!;
    const earlier =
      this.shellFailures[this.shellFailures.length - recovery.period];
    if (!earlier || !sameShellFailure(failure, earlier.failure)) {
      this.reset();
      this.shellFailures.push({ index: 0, failure });
      this.shellFailureIndex = 1;
      return;
    }

    const index = this.shellFailureIndex++;
    this.appendShellFailure(index, failure);
    recovery.stage++;
    this.pattern = 'shell';
    this.rounds = recovery.stage - 1;
    return this.escalate('shell', pending);
  }

  private appendShellFailure(index: number, failure: ShellFailure): void {
    this.shellFailures.push({ index, failure });
    if (this.shellFailures.length > SHELL_FAILURE_HISTORY_LIMIT) {
      this.shellFailures.shift();
    }
  }

  private advanceShellFailureCandidates(
    index: number,
    failure: ShellFailure,
  ): void {
    const previousLead = this.shellFailureLead;
    const previousLeadMatches =
      previousLead === undefined
        ? 0
        : this.shellFailureCandidates[previousLead]!.matches;

    for (let period = 1; period <= SHELL_FAILURE_CYCLE_LIMIT; period++) {
      const candidate = this.shellFailureCandidates[period]!;
      const earlier =
        this.shellFailures[this.shellFailures.length - 1 - period];
      if (index - period < candidate.boundary) {
        candidate.matches = 0;
      } else if (earlier && sameShellFailure(earlier.failure, failure)) {
        candidate.matches++;
      } else {
        candidate.matches = 0;
      }
    }

    // A candidate that has completed another full cycle is established enough
    // to mark an interruption. Shorter candidates must not reuse entries from
    // before that boundary, while a longer overlapping cycle keeps its own
    // evidence and can still become the selected recovery period.
    if (
      previousLead !== undefined &&
      previousLeadMatches >= previousLead &&
      this.shellFailureCandidates[previousLead]!.matches === 0
    ) {
      for (let period = 1; period <= previousLead; period++) {
        const candidate = this.shellFailureCandidates[period]!;
        candidate.matches = 0;
        candidate.boundary = index;
      }
    }
  }

  private selectShellFailureCycle(
    index: number,
  ): { period: number; matches: number } | undefined {
    let selected: { period: number; matches: number } | undefined;
    let selectedSpan = 0;
    for (let period = 1; period <= SHELL_FAILURE_CYCLE_LIMIT; period++) {
      const { matches } = this.shellFailureCandidates[period]!;
      if (
        matches === 0 ||
        !this.isFundamentalShellFailureCycle(index, period, matches)
      ) {
        continue;
      }
      const span = period + matches;
      if (
        span > selectedSpan ||
        (span === selectedSpan && period < (selected?.period ?? period))
      ) {
        selected = { period, matches };
        selectedSpan = span;
      }
    }
    return selected;
  }

  private isFundamentalShellFailureCycle(
    index: number,
    period: number,
    matches: number,
  ): boolean {
    const start = index - period - matches + 1;
    const offset = start - (this.shellFailures[0]?.index ?? start);
    if (offset < 0 || offset + period > this.shellFailures.length) return true;

    for (let smaller = 1; smaller < period; smaller++) {
      if (period % smaller !== 0) continue;
      let repeatsSmaller = true;
      for (let position = smaller; position < period; position++) {
        const current = this.shellFailures[offset + position]!.failure;
        const earlier =
          this.shellFailures[offset + (position % smaller)]!.failure;
        if (!sameShellFailure(current, earlier)) {
          repeatsSmaller = false;
          break;
        }
      }
      if (repeatsSmaller) return false;
    }
    return true;
  }

  private escalate(pattern: Pattern, pending: Content): Decision | undefined {
    // Reordering the same evidence across read/search rounds is not progress.
    const isLookup = (p?: Pattern) =>
      p === 'read' || p === 'search' || p === 'lookup';
    const continuesShellUnknown =
      (pattern === 'shellUnknown' &&
        (this.pattern === 'read' || this.pattern === 'lookup')) ||
      (pattern === 'read' && this.pattern === 'shellUnknown');
    if (continuesShellUnknown) {
      pattern = 'shellUnknown';
    } else if (
      pattern !== this.pattern &&
      isLookup(pattern) &&
      isLookup(this.pattern)
    ) {
      pattern = 'lookup';
    }
    this.rounds =
      this.pattern === pattern ||
      (pattern === 'lookup' && isLookup(this.pattern)) ||
      continuesShellUnknown
        ? this.rounds + 1
        : 1;
    this.pattern = pattern;
    const reason = reasons[pattern];
    const warnAt =
      pattern === 'transcript'
        ? 1
        : pattern === 'shellUnknown'
          ? UNKNOWN_SHELL_WARNING_ROUNDS
          : WARNING_ROUNDS;
    if (this.rounds === warnAt) {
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
    if (this.rounds === warnAt + RECOVERY_ROUNDS) {
      // Summarizing takes far longer than the polling gap, so forgetting the
      // last check keeps recovery latency from clearing the escalation.
      this.lastStatusAt = undefined;
      this.lastSearchAt = undefined;
      return {
        action: 'compact',
        reason,
        instructions: `Preserve the original task, latest useful results and remaining blocker. Record why this sequence stalled. ${reason}`,
        continuation: `<system-reminder>Automatic compaction interrupted a stalled tool sequence. ${reason} Answer from the summary, change approach or explain the blocker.</system-reminder>`,
      };
    }
    if (this.rounds >= warnAt + 2 * RECOVERY_ROUNDS)
      return { action: 'stop', reason };
    return;
  }

  private repeated(entry: SearchEntry, now: number): boolean {
    // A known filter changing from hits to empty (or back) is progress.
    // A new filter can still return exactly the same evidence as before.
    const history = this.searches.filter((s) =>
      isDeepStrictEqual(s.query, entry.query),
    );
    const same = (s?: SearchEntry & { batch: number }) =>
      s !== undefined &&
      s.matched === entry.matched &&
      s.evidence === entry.evidence;
    const own = history.find((s) => s.glob === entry.glob);
    if (own && own.matched !== entry.matched) return false;
    // Widening a filter can reproduce hits just seen under another one, so the
    // baseline is the whole latest batch on that target, newest first: result
    // order is not evidence, one filter's hits are not another filter's
    // baseline, and a batch of the other kind means the results did change.
    const latest = history[0]?.batch;
    const prior = same(own)
      ? own
      : history.find((s) => s.batch === latest && same(s));
    if (!prior) return false;
    if (entry.matched || this.matchedBatch >= prior.batch) return true;
    // An empty search completed successfully. Raising its limit cannot
    // reveal more hits, but a different glob or a paced poll can.
    return (
      entry.evidence === 'empty' &&
      prior === own &&
      (this.lastSearchAt === undefined ||
        now - this.lastSearchAt < POLL_INTERVAL_MS)
    );
  }

  private read(path: string, offset: number, output: string): boolean {
    const header = READ_WINDOW.exec(output);
    if (!header && (offset !== 0 || isUnchangedReadPlaceholder(output)))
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
