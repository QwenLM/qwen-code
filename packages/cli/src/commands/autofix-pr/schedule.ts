/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-pr schedule`: record a watch's scheduled task in its state
// file and print the task's `cron`, `gate` and `prompt`, so the skill creates
// the task from them as they are, and a later session starts the same task
// again (`/autofix-pr resume`) instead of rebuilding it from the user's
// arguments.

import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import type { CommandModule } from 'yargs';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  assertOwnedBySession,
  assertWatching,
  autofixPrPaths,
  MAX_INSTRUCTIONS_CHARS,
  readState,
  resolveWatchRoot,
  requireState,
  WATCH_INTERVALS,
  withWatchLock,
  writeState,
  type AutofixPrState,
  type AutofixPrWatchOptions,
} from './state.js';
import { appendActivity } from './activity.js';
import { assertNoFixInFlight } from './fix.js';
import { loadWatchProfile } from './watch-profile.js';

/** The interval a watch uses when the user gives none (Section 10). */
export const DEFAULT_EVERY = 2;

// The session id goes into the gate command as it is, and as a value: it
// must not read as an option.
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface ScheduledTask {
  cron: string;
  recurring: true;
  gate: string;
  prompt: string;
  /** A daemon session's watch must outlive the idle reclaim of its session:
   * see `scheduledTask`'s `daemon` argument. */
  durable?: true;
  sessionMode?: 'current';
}

/** `qwen serve` marks every child it spawns, and reclaims an idle session. */
function inDaemonSession(): boolean {
  return process.env['QWEN_CODE_SERVE'] === '1';
}

/**
 * The task a watch runs: the gate names the session that owns the watch, so
 * a task left behind by another session stops at its next fire.
 *
 * `daemon` makes it durable and bound to this conversation. A daemon reclaims
 * a session nobody watches after the idle timeout, taking the in-memory
 * scheduler of a session-only task with it and stopping the watch with no
 * report; a bound durable one keeps the session resident and the Web Shell's
 * scheduled-tasks page lists it. A terminal session has nothing to survive,
 * so it keeps the session-only task.
 */
export function scheduledTask(
  state: AutofixPrState,
  watch: AutofixPrWatchOptions,
  daemon = false,
): ScheduledTask {
  if (!SESSION_ID_RE.test(state.sessionId)) {
    throw new Error(
      state.sessionId === ''
        ? `PR #${state.prNumber} was prepared outside a Qwen Code session; a watch needs one (use --once or --audit).`
        : `the session id ${JSON.stringify(state.sessionId)} cannot be named in a command as it is.`,
    );
  }
  const repo = `${state.owner}/${state.repo}`;
  return {
    cron: watch.every === 60 ? '0 * * * *' : `*/${watch.every} * * * *`,
    recurring: true,
    gate:
      `"\${QWEN_CODE_CLI:-qwen}" autofix-pr snapshot ${state.prNumber} --gate ` +
      `--repo ${repo} --host ${state.host} --session ${state.sessionId}` +
      (watch.task ? ` --task ${watch.task}` : ''),
    // The round checks with its first helper that its task still drives
    // the watch: a fire queued before a later schedule is not acted on.
    prompt:
      `Run /autofix-pr tick ${repo}#${state.prNumber}` +
      (watch.task ? ` --task ${watch.task}` : '') +
      (state.inPlace ? ' --in-place' : '') +
      (state.autonomous && state.authorCanPush === true
        ? ' --autonomous'
        : '') +
      (watch.reply ? '' : ' --no-reply') +
      (watch.resolve === false ? ' --no-resolve' : '') +
      (watch.instructions ? ` -- ${watch.instructions}` : ''),
    ...(daemon
      ? { durable: true as const, sessionMode: 'current' as const }
      : {}),
  };
}

/** The user's instructions on one line: a task's prompt is one. */
export function readInstructions(path: string): string {
  if (!existsSync(path)) {
    throw new Error(`no instructions file at ${path}`);
  }
  // A FIFO planted under the name would block, with the watch's lock held.
  if (!lstatSync(path).isFile()) {
    throw new Error(`${path} is not a regular file`);
  }
  // Format characters (bidi controls, zero-width ones) would make the
  // prompt say other than it shows.
  const text = readFileSync(path, 'utf8')
    .replace(/\p{Cf}/gu, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
  if (text.length > MAX_INSTRUCTIONS_CHARS) {
    throw new Error(
      `the instructions are ${text.length} characters; a watch takes at most ${MAX_INSTRUCTIONS_CHARS}.`,
    );
  }
  return text;
}

export interface ScheduleArgs {
  pr: number;
  every?: number;
  noReply?: boolean;
  noResolve?: boolean;
  /** Read the instructions from the watch's instructions file. */
  instructions?: boolean;
  /** Schedule the task recorded already again, for a session that took the
   * watch over: its options, under a new task id. */
  again?: boolean;
}

export function runScheduleRollback(
  pr: number,
  task: string,
  restoreTask?: string,
): { rolledBack: boolean } {
  if (!/^[0-9a-f]{12}$/.test(task)) {
    throw new TypeError(`--rollback must be a 12-hex task id, got ${task}`);
  }
  if (restoreTask !== undefined && !/^[0-9a-f]{12}$/.test(restoreTask)) {
    throw new TypeError(
      `--restore-task must be a 12-hex task id, got ${restoreTask}`,
    );
  }
  const paths = autofixPrPaths(resolveWatchRoot(pr), pr);
  return withWatchLock(paths, pr, () => {
    const state = readState(paths.statePath);
    if (!state || state.prNumber !== pr || state.watch?.task !== task) {
      return { rolledBack: false };
    }
    assertOwnedBySession(state);
    assertNoFixInFlight(paths, pr);
    if (restoreTask) {
      writeState(paths.statePath, {
        ...state,
        watch: { ...state.watch, task: restoreTask },
      });
    } else {
      const { watch: _dropped, ...rest } = state;
      writeState(paths.statePath, rest);
    }
    return { rolledBack: true };
  });
}

export function runSchedule(
  args: ScheduleArgs,
): ScheduledTask & AutofixPrWatchOptions & { previousTask?: string } {
  const paths = autofixPrPaths(resolveWatchRoot(args.pr), args.pr);
  if (
    args.again &&
    (args.every !== undefined ||
      args.noReply ||
      args.noResolve ||
      args.instructions)
  ) {
    throw new TypeError(
      '--again schedules the task recorded already; it takes no other option.',
    );
  }
  const every = args.every ?? DEFAULT_EVERY;
  if (!WATCH_INTERVALS.includes(every)) {
    throw new TypeError(
      `--every must be one of ${WATCH_INTERVALS.join(', ')} minutes, got ${every}`,
    );
  }
  // Read before the lock is taken.
  const profile = args.again ? null : loadWatchProfile();
  const instructions = args.instructions
    ? readInstructions(paths.instructionsPath)
    : (profile?.defaultInstructions ?? '');
  return withWatchLock(paths, args.pr, () => {
    const state = requireState(paths.statePath, args.pr);
    // A watch `cleanup` ended is started again by a start, not here.
    assertWatching(state);
    assertNoFixInFlight(paths, args.pr);
    // One-shot --in-place starts never consented to scheduled rounds; require
    // `prepare --in-place --watch` (or an already-scheduled in-place watch).
    if (state.inPlace && state.inPlaceWatch !== true && !state.watch) {
      throw new Error(
        `PR #${args.pr} is a one-shot in-place watch; start a scheduled watch with \`/autofix-pr ${args.pr} --in-place --watch\`.`,
      );
    }
    // Running someone else's code with the user's credentials in reach is
    // confirmed for one round at a time (`--once` / `--audit` / one-shot
    // `--in-place`), never for a watch; a state that does not say the author
    // can push is no permission either.
    if (state.authorCanPush !== true) {
      const hint = state.inPlace
        ? 'only --once, --audit, or a one-shot --in-place (without --watch or --every)'
        : 'only --once or --audit';
      throw new Error(
        `PR #${args.pr}'s author cannot push to the repository; ${hint} is available for it.`,
      );
    }
    let options: Omit<AutofixPrWatchOptions, 'task'>;
    if (args.again) {
      if (!state.watch) {
        const start = state.inPlace
          ? `/autofix-pr ${args.pr} --in-place --watch`
          : `/autofix-pr ${args.pr}`;
        throw new Error(
          `PR #${args.pr} has no scheduled task recorded; start the watch again with ${start}.`,
        );
      }
      // Field by field: nothing else the file holds reaches the task.
      options = {
        every: state.watch.every,
        reply: state.watch.reply,
        resolve: state.watch.resolve ?? true,
        instructions: state.watch.instructions,
      };
    } else {
      options = {
        every,
        reply: !args.noReply,
        resolve: !args.noResolve,
        instructions,
      };
    }
    // A new id each time: the task made from this output is the watch's
    // only one, and any other's gate answers stop.
    const watch: AutofixPrWatchOptions = {
      ...options,
      task: randomBytes(6).toString('hex'),
    };
    // Checked before anything is recorded: a task that cannot be made is
    // not one to start again.
    const task = scheduledTask(state, watch, inDaemonSession());
    const {
      lastWatch: _replaced,
      auditOnStart: _prevAudit,
      maxPushes: _prevMax,
      ...restState
    } = state;
    const keepPrior = args.again
      ? {
          ...(state.auditOnStart !== undefined
            ? { auditOnStart: state.auditOnStart }
            : {}),
          ...(state.maxPushes !== undefined
            ? { maxPushes: state.maxPushes }
            : {}),
        }
      : {};
    // Environment overrides are per-invocation: never freeze them into state.
    const persistAudit =
      profile?.configured.auditOnStart && !profile.envOverrides.auditOnStart;
    const persistMax =
      profile?.configured.maxPushes && !profile.envOverrides.maxPushes;
    const previousTask = state.watch?.task;
    writeState(paths.statePath, {
      ...restState,
      ...keepPrior,
      ...(persistAudit ? { auditOnStart: profile.auditOnStart } : {}),
      ...(persistMax ? { maxPushes: profile.maxPushes } : {}),
      watch,
      activity: appendActivity(
        state.activity,
        args.again || state.lastWatch ? 'resumed' : 'scheduled',
      ),
    });
    return {
      ...task,
      ...watch,
      ...(previousTask ? { previousTask } : {}),
    };
  });
}

export const scheduleCommand: CommandModule = {
  command: 'schedule <pr>',
  describe:
    "Record a watch's scheduled task and print its cron, gate and prompt for cron_create",
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .option('every', {
        type: 'number',
        requiresArg: true,
        describe: `Minutes between checks (${WATCH_INTERVALS.join(', ')}; default ${DEFAULT_EVERY})`,
      })
      .option('reply', {
        type: 'boolean',
        default: true,
        describe:
          'Rounds post their replies; --no-reply records what they handled without posting',
      })
      .option('resolve', {
        type: 'boolean',
        default: true,
        describe:
          'Rounds resolve review threads they fixed; --no-resolve leaves them open',
      })
      .option('instructions', {
        type: 'boolean',
        default: false,
        describe:
          "Take the user's instructions for every round from .qwen/tmp/autofix-pr-<pr>-instructions.txt",
      })
      .option('again', {
        type: 'boolean',
        default: false,
        describe:
          'Schedule the task recorded already again, under a new id (after a take-over)',
      })
      .option('rollback', {
        type: 'string',
        hidden: true,
        requiresArg: true,
        describe: 'Revert an unconfirmed schedule generation',
      })
      .option('restore-task', {
        type: 'string',
        hidden: true,
        requiresArg: true,
        describe: 'Previous task generation to restore during rollback',
      }),
  handler: (argv) => {
    if (typeof argv['rollback'] === 'string') {
      writeStdoutLine(
        JSON.stringify(
          runScheduleRollback(
            Number(argv['pr']),
            argv['rollback'],
            typeof argv['restoreTask'] === 'string'
              ? argv['restoreTask']
              : undefined,
          ),
        ),
      );
      return;
    }
    writeStdoutLine(
      JSON.stringify(
        runSchedule({
          pr: Number(argv['pr']),
          every:
            argv['every'] === undefined ? undefined : Number(argv['every']),
          noReply: argv['reply'] === false,
          noResolve: argv['resolve'] === false,
          instructions: Boolean(argv['instructions']),
          again: Boolean(argv['again']),
        }),
      ),
    );
  },
};
