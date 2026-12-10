/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The reverse-audit loop's clock.
//
// The iterative reverse audit (Step 5) is the one stage of a review whose cost
// is open-ended: each round is a fan-out (one auditor per chunk on a 3B plan),
// each round's findings go back through verification, and the loop runs until
// two consecutive dry rounds or the plan's round cap (one value per topology:
// 10 on a 3A diff, 5 on a 3B one, and 3 when huge — but only under an EXPLICIT
// clock, CI's epoch or `--deadline`, since that reduction answers a ceiling;
// 5 when huge under the plan's default wall). On a PR where every round
// finds something, that is the whole budget. Measured on a real CI run
// (#8368, +1699 lines): the audit loop ran to the 5-round cap, consumed 3.5 of
// the job's 4 budgeted hours, and the outer GNU-timeout kill arrived while
// round 5's findings were still being verified — the review died holding
// every confirmed finding it had, and nothing reached the pull request.
//
// So a time-budgeted run tells the CLI its deadline, and the round *builder*
// refuses to start a round that no longer fits. Two quantities have to fit,
// not one: the tail (the last verification, compose-review, submission — the
// reserve) AND the round being admitted, whose cost the gate now measures
// instead of guessing — the loop's terminal round is by construction the one
// that starts closest to the boundary, so a gate that admits a round on the
// reserve alone re-creates the killed-mid-verification failure one round wide.
// Each admission is stamped on disk; the next admission reads the previous
// stamp and uses the observed round cost, falling back to a conservative
// constant for round 1 (which starts with the most headroom).
//
// The refusal is deterministic twice over: the builder exits 4 with no prompt
// built (there is no round to launch without it), and a `budget-stop.json`
// marker is written beside the prompt records so `compose-review` synthesizes
// the verdict-capping disclosure itself — the orchestrator's copy of the
// entry is a courtesy to the terminal reader, not the mechanism.
//
// Where the deadline comes from, in order: the environment's epoch when CI
// exports one; else the wall the plan recorded at capture — a `--deadline
// <minutes>`, or the topology's own default (8h/12h/16h by tier) — added to
// the CURRENT attempt's start, so a `--resume` that starts a new attempt (a
// fresh session) renews it; else nothing, when
// the capture was told `--deadline none`. So a local run now has a wall too,
// and it is a LIVENESS bound: sized above what a healthy run at the round
// cap spends, so it bites only a loop that has stopped converging. The huge
// tier's round reduction keys on an EXPLICIT clock (env or flag), never on
// the default — see `hasReviewDeadline`.
// A malformed value fails OPEN at its own level: a broken environment
// variable falls through to the plan's wall, a broken plan field to no wall
// (the gate stays silent; the outer kill still bounds the run) — never a
// wedge of every budgeted review at round 1.

import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { resolveReviewWorkflowConcurrency } from '@qwen-code/qwen-code-core/agents/runtime/review-workflow.js';
import { promptRecordDir, runEpochMs } from './prompt-record.js';
import { currentSessionEntry } from './run-ledger.js';
import { sizeTier, type DiffSize, type SizeTier } from './budget.js';

/**
 * Unix seconds at which the review process will be killed. Set by CI. Wins
 * over the wall a plan records, because it is the one that is enforced from
 * outside.
 */
export const DEADLINE_ENV = 'QWEN_REVIEW_DEADLINE_EPOCH';

/**
 * The default wall a capture records when told nothing, by topology tier, in
 * seconds. A LIVENESS bound, not a cost calibration: cost is the round cap's
 * business, so this must sit ABOVE what a healthy run at that cap spends and
 * bite only a loop that has stopped converging. Sized from the repository's
 * own CI review runs (83 runs of ten minutes or more on 2026-09-09 and 09-11
 * that the Actions API tied to a PR, every attempt under the workflow's
 * gate — 3h for a PR of ≤ 300 changed lines, 6h above, halved to a
 * 90-minute floor for micro and docs-only PRs):
 *
 *   3A    un-gated runs (6h budget) posted at 106–293 min; the 3h budget
 *         stopped runs "before round 3" at 142–196 min, so it is below a
 *         healthy 3A run, and 6h is a thin margin over 293. 8h admits
 *         rounds until ~6.2h elapsed (the reserve plus the 30-minute
 *         round-1 estimate must still remain at admission).
 *   3B    every POSTED run past ~4.5h was gate-stopped between rounds 3
 *         and 5 (270–337 min), two more were killed at the 6h wall with
 *         nothing posted, and the two that ran the cap of 5 out posted at
 *         328 and 333 min — a healthy 3B run is 5.5–8h. 12h admits rounds
 *         until ~9.2h elapsed at a 90-minute round.
 *   huge  two of the four posted runs were stopped "before round 3" at
 *         the 6h wall, the others posted at 345 and 354 min; without an
 *         explicit clock the cap is 5 and a round is ~90 min, so a healthy
 *         run is ~10h or more. 16h admits rounds until ~13.2h elapsed.
 *
 * — 1.5–2× the longest healthy run: measured for 3A (293 min), PROJECTED
 * for 3B and huge from runs the CI wall itself cut (5.5–8h and ~10h are
 * inferences from where the gate stopped them, not observed finishes), in
 * whole hours a reader can hold in their head. The figure that bites is
 * not the wall but the last admission — wall minus the reserve (a third,
 * capped at 4800 s: 80 min on all three) minus the round estimate — and
 * each of those sits above its tier's longest healthy run too. 3A has no
 * single CI budget: its PRs straddle the 300-line band. Calibrated
 * against the wall, not the round: the gate prices rounds itself (#9243 is
 * the size-aware first-round estimate that is still open). An operator who
 * knows better passes `--deadline`.
 */
export const DEFAULT_DEADLINE_SECONDS: Readonly<Record<SizeTier, number>> = {
  small: 8 * 3600,
  large: 12 * 3600,
  huge: 16 * 3600,
};

/**
 * The reserve a finite review wall implies — the rule the review workflow
 * applies to the budget it exports (`attempt_timeout / 3`, capped at 4800),
 * so a wall the plan carries and one the environment carries price their
 * tails alike. The floor differs on purpose: the workflow floors at 600, but
 * `verifyBudgetExhausted` rests on the compose floor never exceeding the
 * reserve, so a plan wall floors at the EFFECTIVE compose floor — the
 * `COMPOSE_FLOOR_ENV` override when it raises the floor, else the 1200
 * default (a disabled or lowered floor never shrinks the reserve below
 * 1200). Equal at the floor, inside above it; the round gate still fires
 * first either way, because it prices the round on top of the reserve.
 * Used for plan-sourced deadlines and explicit `review run` budgets. The
 * latter exports the result as `RESERVE_ENV`; other environment deadlines
 * keep `RESERVE_ENV` / `DEFAULT_RESERVE_SECONDS`, which CI already scales.
 * Without `env` the default floor applies — the up-front
 * `--deadline` check prices that way, so a capture's ruling does not move
 * with the shell it happens to run in.
 */
export function planReserveSeconds(
  deadlineSeconds: number,
  env: NodeJS.ProcessEnv = {},
): number {
  const floor = Math.max(
    DEFAULT_COMPOSE_FLOOR_SECONDS,
    readNonNegativeSeconds(
      env,
      COMPOSE_FLOOR_ENV,
      DEFAULT_COMPOSE_FLOOR_SECONDS,
    ),
  );
  return Math.max(
    floor,
    Math.min(
      DEFAULT_RESERVE_SECONDS,
      Math.max(DEFAULT_COMPOSE_FLOOR_SECONDS, Math.floor(deadlineSeconds / 3)),
    ),
  );
}

/** Override for the tail reserve, in seconds. */
export const RESERVE_ENV = 'QWEN_REVIEW_DEADLINE_RESERVE_SECONDS';

/**
 * What must still fit after the last reverse-audit round completes: the
 * verification of that round's findings, compose-review, anchor resolution
 * and the submission itself.
 *
 * Under the pipelined loop (SKILL.md Step 5), a round's verification
 * launches WITH the next round's auditors instead of sitting between
 * admissions — so the admission-to-admission span the gate measures
 * contains no verification pass, and the terminal round's verification has
 * exactly one cover: this reserve. That makes the reserve's sizing the
 * whole margin, not a top-up on an overlap the measurement already
 * carried — so the estimate refuses to be optimistic too: it prices the
 * round from the COSTLIEST span the run has measured (see
 * `expectedRoundSeconds`), because round costs do not climb smoothly —
 * each round re-reads the diff against a longer findings list, and a
 * repair relaunch lands mid-loop and makes one round the expensive one —
 * and the newest span alone under-predicts the next in exactly the runs
 * that end near the boundary. Over-reserving ends the loop at most one
 * round early, disclosed as a budget stop; under-reserving is #8368 —
 * killed mid-verification, holding every confirmed finding.
 *
 * Sized from the only tail measurement the record holds (#8368, +1699
 * lines): the loop ended with half an hour left and the outer kill found
 * round 5's verification STILL RUNNING — the tail had consumed more than 30
 * minutes and was nowhere through (compose, anchor resolution and
 * submission never started). No upper bound was ever measured, so the size
 * is insurance, not arithmetic: pipelining made this reserve the terminal
 * round's ONLY cover, and until pipelined runs measure their tails, the
 * reserve buys the unknown, not the known. Over-reserving ends the loop at
 * most one round early, disclosed as a budget stop; under-reserving is
 * #8368.
 *
 * This is only the fallback: the budget itself is
 * chosen outside the CLI (a repository variable, a workflow input, a
 * `/review --timeout=N` comment), so the review workflow passes a reserve
 * scaled to the budget it resolved rather than trusting this constant to fit
 * an arbitrary one. The workflow caps that scaled reserve at this same
 * number (`.github/workflows/qwen-code-pr-review.yml`) — keep the two in
 * sync. A wall the PLAN carries gets the same scaling in-process
 * (`planReserveSeconds`), so a local run's default wall prices its tail the
 * way a CI budget of the same length would.
 */
export const DEFAULT_RESERVE_SECONDS = 4800;

/**
 * The slice of the tail that composing and submitting a review need on
 * their own, with no verification in it. The reserve above covers the
 * terminal round's verification PLUS this; a review that stops verifying at
 * this boundary still composes and posts everything it has proved.
 *
 * A distinct, smaller floor exists because the two costs fail differently.
 * A round's verification scales with its finding count and — on a security
 * PR whose findings are shell/git bypasses re-checked with real filesystem
 * E2E — with the per-finding cost, without bound; compose-review is one CLI
 * call and the submission a handful of `gh` calls, both bounded. So the
 * verification is what a wall runs into, and the fix is to gate the
 * VERIFIER on this floor: below it, no verify shard is built, the
 * findings in hand keep their `— [unverified]` tag (compose-review caps the
 * verdict on it), and compose still runs. Measured: PR #8687, a 4 269-line
 * cross-worktree git guard, ran the audit to a correct budget stop with
 * ~110 minutes left, then a single hand-rolled re-verification agent
 * re-running a 15-family bypass battery with real bash+git consumed all of
 * it — the wall hit mid-verification, compose never ran, and ~20
 * E2E-confirmed Critical bypasses were never posted. Twenty minutes is
 * insurance sized like the reserve, not arithmetic: compose + anchor
 * resolution + submit has no measured upper bound, and over-reserving only
 * ends verification a shard early, disclosed as an unverified tag.
 */
export const DEFAULT_COMPOSE_FLOOR_SECONDS = 1200;

/** Override for the compose floor, in seconds. */
export const COMPOSE_FLOOR_ENV = 'QWEN_REVIEW_DEADLINE_COMPOSE_FLOOR_SECONDS';

/**
 * The admission estimate for a round nothing has measured yet — round 1, or
 * a record dir that lost its stamps. Thirty minutes covers a measured
 * small-PR round (~17 min, #8456) with margin; a large PR's first round may
 * exceed it, but round 1 starts with the most headroom, and every later
 * admission uses the previous round's observed cost instead of this.
 */
export const DEFAULT_ROUND_SECONDS = 1800;

/** Floor for an observed round cost — a quick same-round rebuild is not a round. */
const MIN_OBSERVED_ROUND_SECONDS = 600;

interface RoundStamp {
  round: number | null;
  atMs: number;
}

const STAMPS_FILE = 'budget-rounds.json';
const STOP_FILE = 'budget-stop.json';

/**
 * Claim the retirement-degradation NOTE's slot for `round`, this run:
 * `true` at most once per round per run, across PROCESSES — Step 3B
 * builds each chunk in its own CLI process, and the claim file's atomic
 * `wx` create is the inter-process exclusion a read-modify-write sidecar
 * does not have (#9272: 24 concurrent builds all claimed one slot, and
 * the JSON tore). One claim file per round, fenced to the run by its
 * mtime against the plan's epoch — a previous run's claim must not
 * silence this run's channel; the stale-claim remove-then-create window
 * can double-print, which is the verbose side and accepted. Every other
 * failure fails toward PRINTING: the note is the diagnostic, and silence
 * is the only wrong answer here (#9206).
 */
export function claimRetirementDegradeNote(
  planPath: string,
  round: number | undefined,
): boolean {
  const dir = promptRecordDir(planPath);
  const file = join(dir, `retirement-degrade-note-round-${round ?? 'x'}.json`);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // An uncreatable record dir is not a claim — the note must still
    // print. A recursive mkdir throws EEXIST when the path exists but is
    // NOT a directory, and the create's catch below reads only the `wx`
    // EEXIST as "claimed already"; conflating the two silenced the note
    // on every round of a run whose record path was a regular file
    // (#9272).
    return true;
  }
  // A previous-run claim must be reclaimed. Fence it by SHAPE and by its
  // own `atMs` vs the strict plan epoch (#9272 — file mtimes are not
  // reliable across runners, so the fence reads the claim's CONTENT).
  // `recursive` so a directory occupant clears. A non-file, an
  // unreadable/corrupt claim, and a readable claim older than the epoch
  // are all NOT this run's claim and are removed; the absence case (no
  // occupant) needs no removal.
  try {
    const st = statSync(file);
    let stale: boolean;
    if (!st.isFile()) {
      stale = true;
    } else {
      try {
        stale =
          JSON.parse(readFileSync(file, 'utf8')).atMs <
          statSync(planPath).mtimeMs;
      } catch {
        // Corrupt/unreadable content is not a claim — a torn concurrent
        // write would otherwise sit at the path and EEXIST-silence the
        // note forever (#9272).
        stale = true;
      }
    }
    if (stale) {
      rmSync(file, { force: true, recursive: true });
    }
  } catch {
    // Absent occupant — the create below is the claimant.
  }
  try {
    writeFileSync(
      file,
      JSON.stringify({ round: round ?? null, atMs: Date.now() }),
      { flag: 'wx' },
    );
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return true;
    // EEXIST: claimed already this run — but only when the occupant is
    // the claim FILE. A directory or other non-file at the claim path
    // holds no claim, and treating it as one silences the NOTE forever —
    // the only wrong answer here (#9272).
    try {
      return !statSync(file).isFile();
    } catch {
      return true;
    }
  }
}

// The run-epoch fence is shared with every other per-run artifact (the
// prompt records, the transcripts, the session ledger) — one definition in
// `prompt-record.ts`, so a change to it cannot apply to some readers and not
// others. The stamps and the stop marker key on the plan path, which is
// stable per PR; its mtime dates the run.

/**
 * The admission stamps written so far THIS RUN, oldest first. Unreadable →
 * empty; a stamp older than the plan's own capture belonged to a previous
 * run of the same PR and is dropped (see `runEpochMs`).
 */
export function readRoundStamps(planPath: string): RoundStamp[] {
  try {
    const raw = readFileSync(
      join(promptRecordDir(planPath), STAMPS_FILE),
      'utf8',
    );
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const epoch = runEpochMs(planPath);
    return parsed.filter(
      (e): e is RoundStamp =>
        typeof e === 'object' &&
        e !== null &&
        typeof (e as RoundStamp).atMs === 'number' &&
        (e as RoundStamp).atMs >= epoch,
    );
  } catch {
    return [];
  }
}

/**
 * Record an admission. One stamp per round PER ATTEMPT: a per-chunk rebuild
 * of a round already admitted must not shrink the observed cost of the
 * round before it, while a dead attempt's stamp for the round (kept across
 * a round-cap resume) must not hide this attempt's admission of it.
 * Write errors are swallowed for the same reason `recordPrompt` swallows
 * them — a read-only tmp dir must not stop a review being built.
 */
export function stampRound(
  planPath: string,
  round: number | undefined,
  nowMs: number = Date.now(),
  env: NodeJS.ProcessEnv = {},
): void {
  try {
    const stamps = readRoundStamps(planPath);
    // One per round PER ATTEMPT: a dead attempt's stamp for this round (kept
    // across a round-cap resume) must not stop this attempt's admission of
    // the same round from being measured — the pricers read only this
    // attempt's stamps, and an unmeasured round prices at the constant.
    if (
      round !== undefined &&
      attemptStamps(planPath, env).some((s) => s.round === round)
    ) {
      return;
    }
    stamps.push({ round: round ?? null, atMs: nowMs });
    const dir = promptRecordDir(planPath);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, STAMPS_FILE), JSON.stringify(stamps));
  } catch {
    // Informational bookkeeping; the gate falls back to its constant.
  }
}

/**
 * The costliest of `stamps`' admission-to-admission spans — each span ends
 * at the next stamp, the last at `endMs` — floored at the observation
 * floor; `null` when there are no stamps.
 */
function costliestSpanSeconds(
  stamps: RoundStamp[],
  endMs: number,
): number | null {
  if (stamps.length === 0) return null;
  let maxSeconds = 0;
  for (let i = 0; i < stamps.length; i++) {
    const end = i + 1 < stamps.length ? stamps[i + 1].atMs : endMs;
    maxSeconds = Math.max(
      maxSeconds,
      Math.round((end - stamps[i].atMs) / 1000),
    );
  }
  return Math.max(MIN_OBSERVED_ROUND_SECONDS, maxSeconds);
}

/**
 * What the round about to be admitted is expected to cost, in seconds: the
 * COSTLIEST round the run has measured (admission-to-admission — its audit
 * fan-out and the orchestration around it; under the pipelined loop a
 * round's verification overlaps the NEXT round instead of sitting between
 * admissions, so it is not in this measure, and the terminal round's
 * verification is exactly what the deadline's reserve covers) when a stamp
 * exists, else the conservative constant. The costliest, not the newest:
 * the reserve is the terminal round's only cover, and the run's own worst
 * span is the evidence of what a round can cost — a newest-only estimate
 * nets a mid-loop repair relaunch away the round after it lands, in
 * exactly the runs that end near the boundary. A stamp of the SAME round
 * is ignored — that is a rebuild, and measuring it would report a round
 * as cheap because its prompts were built twice quickly.
 */
export function expectedRoundSeconds(
  planPath: string,
  round: number | undefined,
  nowMs: number = Date.now(),
  env: NodeJS.ProcessEnv = {},
): number {
  const stamps = attemptStamps(planPath, env).filter(
    (s) => round === undefined || s.round !== round,
  );
  return costliestSpanSeconds(stamps, nowMs) ?? DEFAULT_ROUND_SECONDS;
}

/**
 * The stamps that price THIS attempt's rounds: those at or after the
 * attempt's start. A `--resume` from a new session keeps the stamps when a
 * round-cap marker stands (they are the CLI's own record that the rounds
 * were admitted, and `--chunk` rebuilds read them), but the span from the
 * dead attempt's last admission to now crosses the death gap and would
 * price a round at hours — refusing a rebuild on a wall the resume has
 * just renewed. The wall restarts from the session's ledger entry; so does
 * the pricing. Without an entry (the first attempt, or a same-session
 * resume, whose pause the docs charge to the wall) every stamp counts.
 */
function attemptStamps(planPath: string, env: NodeJS.ProcessEnv): RoundStamp[] {
  const stamps = readRoundStamps(planPath);
  const session = currentSessionEntry(planPath, env);
  if (session === null) return stamps;
  const start = Math.round(session.atMs);
  return stamps.filter((s) => s.atMs >= start);
}

/**
 * What the ADMISSION itself commits, in seconds — `expectedRoundSeconds`,
 * except when the round being admitted launches while its predecessor is
 * still in flight: the convergence pair's second member, built in the same
 * response as the first. The predecessor's stamp is fresher than the
 * observation floor — nothing has measured the round yet, and no elapsed
 * time has paid for it — so the admission must cover BOTH members' wall,
 * not just its own. That wall is the pair's two fan-outs sharing the
 * tool-concurrency pool: ceil(2C/N) waves against one round's ceil(C/N),
 * for C auditors on a pool of N, and the first never exceeds twice the
 * second — so the price is the single-round estimate scaled by exactly
 * those waves: one round's price when the pool holds both members at once
 * (the 3A shape, and a 3B pair whose chunks fit), more as the pool
 * serializes them, and never beyond the two-round bound whatever the pool.
 * Pricing the second member off the just-written first stamp instead — a
 * seconds-old span clamped to the floor — committed the pair at one
 * round's price for up to two rounds' wall, and near the deadline the
 * pair consumed the reserve and hit the outer timeout before posting.
 *
 * The price deliberately covers the pair's AUDITOR fan-outs only: the pair
 * launches in the same response as the Step 4 verifier shards, which share
 * the same pool waves, and if they stretch the batch past the priced waves
 * the extra wall is bounded by the verifier batch's own wave count — one
 * wave for any normal finding set — which the reserve the gate holds ahead
 * of every admission is there to carry.
 *
 * One ledger shape the price does not correct: the pair stamps rounds 1
 * and 2 seconds apart, so after the pair returns, the span from round 2's
 * stamp to the next admission covers the pair's whole wall, and every solo
 * round after it prices at up to twice its true cost. Accepted
 * conservatism: an over-priced gate refuses a round near the deadline that
 * would have fit — a capped verdict that still posts — never the
 * killed-before-compose shape the gate exists to prevent.
 */
export function expectedAdmissionSeconds(
  planPath: string,
  round: number | undefined,
  fanOutWidth: number,
  env: NodeJS.ProcessEnv,
  nowMs: number = Date.now(),
): number {
  const stamps = attemptStamps(planPath, env).filter(
    (s) => round === undefined || s.round !== round,
  );
  const last = stamps.length > 0 ? stamps[stamps.length - 1] : undefined;
  const predecessorInFlight =
    last !== undefined && nowMs - last.atMs < MIN_OBSERVED_ROUND_SECONDS * 1000;
  if (!predecessorInFlight) {
    return expectedRoundSeconds(planPath, round, nowMs, env);
  }
  const single =
    costliestSpanSeconds(stamps.slice(0, -1), last.atMs) ??
    DEFAULT_ROUND_SECONDS;
  const pool = resolveReviewWorkflowConcurrency(env);
  const width = Math.max(1, Math.floor(fanOutWidth));
  const pairWaves = Math.ceil((2 * width) / pool);
  const roundWaves = Math.ceil(width / pool);
  return Math.ceil((single * pairWaves) / roundWaves);
}

/**
 * The least a build the caller cannot name the round of could be priced
 * at. `compose-review` waives a FIX that says `--round <k>` when the gate
 * would refuse it, but k is the orchestrator's to fill in, and the estimate
 * turns on it: `--round k` excludes round k's own stamps (a same-round
 * rebuild's admission is no predecessor), which can raise the price
 * (merging two spans), lower it (dropping the only measured span, or the
 * in-flight state a narrow pool doubles) or leave it at the constant. No
 * shortcut orders these — the stamps are in write order, a repair round
 * appends a small round number after larger ones, and round-less stamps
 * are priced but never named — so every k is priced: each stamped round,
 * and "no exclusion" for every k without a stamp. The least is what the
 * waiver may assume: it then fires only when the gate would refuse the
 * rebuild whichever round it names, erring toward keeping the FIX.
 */
export function cheapestRebuildAdmissionSeconds(
  planPath: string,
  fanOutWidth: number,
  env: NodeJS.ProcessEnv,
  nowMs: number = Date.now(),
): number {
  const candidates = new Set<number | undefined>([undefined]);
  for (const s of attemptStamps(planPath, env)) {
    if (s.round !== null) candidates.add(s.round);
  }
  let least = Number.POSITIVE_INFINITY;
  for (const round of candidates) {
    least = Math.min(
      least,
      expectedAdmissionSeconds(planPath, round, fanOutWidth, env, nowMs),
    );
  }
  return least;
}

export interface BudgetExhausted {
  /** Whole seconds until the deadline; can be negative when already past. */
  remainingSeconds: number;
  /** The tail reserve the remaining time failed to clear. */
  reserveSeconds: number;
  /** The admission estimate for the refused round itself. */
  expectedRoundSeconds: number;
}

/** What `--deadline` parsed to: minutes as seconds, no wall, or the tier's. */
export type DeadlineOption = { seconds: number } | 'none' | 'default';

/**
 * Parse the `--deadline` option: a whole, positive number of minutes, or
 * `none`; omitted means the tier's default. Anything else is a usage error
 * — a wall that silently became the default because a value did not parse
 * is a wall the operator does not know they have.
 */
export function parseDeadlineOption(
  raw: unknown,
  env: NodeJS.ProcessEnv = {},
): DeadlineOption {
  if (raw === undefined) return 'default';
  // Echo the value back bounded: a 310-digit "number" — or the array a
  // repeated flag arrives as — is a usage error, not a message to
  // reproduce in full. A string is counted in code points, so the count
  // is what the operator typed.
  const shown = (() => {
    if (typeof raw === 'string') {
      const points = Array.from(raw);
      return points.length > 40
        ? `${JSON.stringify(points.slice(0, 40).join(''))}… (${points.length} characters)`
        : JSON.stringify(raw);
    }
    let serialized: string;
    try {
      serialized = String(JSON.stringify(raw));
    } catch {
      try {
        serialized = String(raw);
      } catch {
        serialized = Object.prototype.toString.call(raw);
      }
    }
    const points = Array.from(serialized);
    return points.length > 40 ? `${points.slice(0, 40).join('')}…` : serialized;
  })();
  const usage = () =>
    new TypeError(
      `--deadline must be a whole number of minutes or \`none\`, got ${shown}`,
    );
  // yargs hands `--no-deadline` over as `false`: a usage error, not a crash
  // on `.trim`. A blank value is one too — `--deadline "$UNSET"` in a script
  // must not quietly take the default it was trying to override.
  if (typeof raw !== 'string') throw usage();
  const text = raw.trim();
  if (text === '') throw usage();
  if (text.toLowerCase() === 'none') return 'none';
  // Digits only, and a SAFE integer: a 310-digit "number" parses to
  // Infinity, which would record as JSON `null` (no wall) after the capture
  // had already priced the tier as explicitly clocked.
  const minutes = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(minutes) || minutes <= 0) throw usage();
  const seconds = minutes * 60;
  // A wall that provably cannot hold a convergence is refused here, not
  // discovered after the capture has spent the fan-out: the loop's shortest
  // finish is two consecutive dry rounds, and the gate admits a round only
  // while the round's estimate plus the reserve still remain — STRICTLY
  // more than the sum, since the wall is spent from the moment of capture.
  // The RULING is priced from the default reserve rule, so it is the same
  // in every shell; `env` reaches only the message, whose "shortest wall"
  // figure must be one `validateDeadlineFlag` accepts under THIS shell.
  const floor = minimumDeadlineSeconds(seconds);
  if (seconds <= floor) {
    throw new TypeError(deadlineTooShort(minutes, floor, 'default', env));
  }
  return { seconds };
}

/**
 * The capture-time validation of `--deadline`, both bars in one place: the
 * grammar and the env-free convergence floor (`parseDeadlineOption`), then
 * — unless `shellPriced` is false — the same floor priced the way the GATE
 * will price this wall in the shell at hand: the `RESERVE_ENV` override
 * when set, else the plan's reserve floored at the effective compose floor
 * (`effectiveMinimumDeadlineSeconds`, the expression
 * `reverseAuditBudgetExhausted` evaluates). The shell bar is skipped when
 * the environment exports an epoch: the flag is inert at every gate while
 * that epoch stands, and the shell a later env-less continuation runs in is
 * not this one — a wall recorded that way can be refused at round 1 there
 * if THAT shell raises the reserve or the floor. Pure given `env`, so the
 * capture commands run it up front, before any fetch, lease or planning
 * work, and `captureDeadline` runs it again at the plan write. A
 * `fetch-pr --resume` passes `shellPriced: false` up front: the flag is
 * ignored on a resumed plan, so only the grammar and the default rule are
 * owed there; a resume that falls through to a fresh capture meets the
 * shell bar the moment the fallthrough is ruled, before the stale worktree
 * is destroyed.
 */
export function validateDeadlineFlag(
  env: NodeJS.ProcessEnv,
  raw: unknown,
  opts: { shellPriced?: boolean } = {},
): DeadlineOption {
  // With the shell bar off, the message's "shortest wall" figure must be
  // the default rule's too — the bars the caller is actually held to.
  const option = parseDeadlineOption(
    raw,
    opts.shellPriced === false ? {} : env,
  );
  if (option === 'none' || option === 'default') return option;
  if (opts.shellPriced === false) return option;
  if (readEnvDeadlineSeconds(env) !== null) return option;
  const floor = effectiveMinimumDeadlineSeconds(env, option.seconds);
  if (option.seconds <= floor) {
    throw new TypeError(
      deadlineTooShort(option.seconds / 60, floor, 'shell', env),
    );
  }
  return option;
}

/** Minutes for a message, floored to one decimal so sums never overshoot. */
export function minutesText(seconds: number): string {
  const tenths = Math.floor(seconds / 6);
  return tenths % 10 === 0 ? String(tenths / 10) : (tenths / 10).toFixed(1);
}

/** `minutesText` with its noun: "1 minute", "1.5 minutes", "80 minutes". */
export function minutesPhrase(seconds: number): string {
  const n = minutesText(seconds);
  return `${n} minute${n === '1' ? '' : 's'}`;
}

/**
 * How much of the wall is left, or how long ago it ran out — one phrase
 * for every stderr line that says it (the withheld-FIX notes, the resume
 * note), so the boundary reads the same everywhere: under a minute is
 * "under a minute", not "0 minutes", and the first minute past the wall is
 * "just ran out".
 */
export function wallLeftText(remainingSeconds: number): string {
  if (remainingSeconds >= 60) {
    return `${minutesPhrase(remainingSeconds)} of the wall left`;
  }
  if (remainingSeconds > 0) return 'under a minute of the wall left';
  if (remainingSeconds > -60) return 'the wall just ran out';
  return `the wall ran out ${minutesPhrase(-remainingSeconds)} ago`;
}

/**
 * The refusal for a wall that cannot hold a convergence, from whichever bar
 * refused it: the default rule, or this shell's pricing. Two numbers, both
 * true: what THIS wall would need under that bar (its own reserve grows
 * with it, so that figure is not an instruction) and the shortest wall
 * `validateDeadlineFlag` admits under BOTH bars in `env` — the number to
 * reach for, or the statement that no wall under a day can, when an
 * override has put every wall out of reach.
 */
function deadlineTooShort(
  minutes: number,
  floor: number,
  bar: 'default' | 'shell',
  env: NodeJS.ProcessEnv,
): string {
  const reserve = floor - 2 * DEFAULT_ROUND_SECONDS;
  const shortest = shortestDeadlineMinutes(env);
  // The "need more than N" figure is this wall's own; it moves with the
  // wall only where the reserve does — a third of the wall — not in the
  // floor band nor under a flat `RESERVE_ENV` override, so say so only
  // when it is true.
  const reserveFor = (wallSeconds: number): number =>
    bar === 'default'
      ? planReserveSeconds(wallSeconds)
      : readNonNegativeSeconds(
          env,
          RESERVE_ENV,
          planReserveSeconds(wallSeconds, env),
        );
  const grows = reserveFor(minutes * 60 + 60) > reserveFor(minutes * 60);
  return (
    `--deadline ${minutes} cannot hold a convergence: two rounds at the ` +
    `${DEFAULT_ROUND_SECONDS / 60}-minute estimate plus the ` +
    `${minutesText(reserve)}-minute reserve this wall would keep ` +
    (bar === 'default'
      ? 'under the default rule '
      : "under this shell's reserve / compose-floor overrides ") +
    `need more than ${Math.floor(floor / 60)} minutes` +
    (grows ? ' (a longer wall keeps a larger reserve)' : '') +
    '; ' +
    (shortest === null
      ? "no wall under 24 hours can hold one under this shell's reserve / " +
        'compose-floor overrides'
      : `the shortest wall that can hold one here is ${shortest} minutes`) +
    ` — and the fan-out before round 1 spends any wall too`
  );
}

/**
 * The shortest `--deadline` that `validateDeadlineFlag` admits under `env`,
 * in whole minutes — BOTH bars: the default rule always, and the shell's
 * pricing unless an epoch makes the flag inert. The reserve a wall implies
 * grows with the wall, so this is a fixed point, found by scanning rather
 * than solved, so it follows the pricing instead of a constant that can
 * drift. 91 under the default rule; `null` when no wall under a day
 * qualifies (a reserve override near or past the scan's end).
 */
export function shortestDeadlineMinutes(
  env: NodeJS.ProcessEnv = {},
): number | null {
  const shellBar = readEnvDeadlineSeconds(env) === null;
  for (let m = 1; m <= 24 * 60; m++) {
    const s = m * 60;
    if (s <= minimumDeadlineSeconds(s)) continue;
    if (shellBar && s <= effectiveMinimumDeadlineSeconds(env, s)) continue;
    return m;
  }
  return null;
}

/**
 * `minimumDeadlineSeconds` priced the way the GATE will price this wall in
 * the shell at hand: the `RESERVE_ENV` override when set, else the plan's
 * reserve floored at the effective compose floor — the same expression
 * `reverseAuditBudgetExhausted` evaluates for its reserve. What
 * `validateDeadlineFlag` refuses on, so a wall this shell's pricing cannot
 * hold a convergence under is not recorded. (Not "the gate refuses at zero
 * elapsed": the gate needs one round plus the reserve; the bar is two.)
 */
export function effectiveMinimumDeadlineSeconds(
  env: NodeJS.ProcessEnv,
  wallSeconds: number,
): number {
  return (
    readNonNegativeSeconds(
      env,
      RESERVE_ENV,
      planReserveSeconds(wallSeconds, env),
    ) +
    2 * DEFAULT_ROUND_SECONDS
  );
}

/**
 * The wall a `--deadline` must strictly exceed under the DEFAULT pricing:
 * two rounds at the round estimate (a convergence needs two consecutive dry
 * rounds, and the convergence pair's second member can be priced at both)
 * plus the reserve the wall implies. Deliberately env-free — see
 * `parseDeadlineOption`. Not a promise of admission: the fan-out and
 * verification before round 1 spend the wall as well, and the gate prices
 * rounds from what it measures.
 */
export function minimumDeadlineSeconds(wallSeconds: number): number {
  return planReserveSeconds(wallSeconds) + 2 * DEFAULT_ROUND_SECONDS;
}

/** The plan fields a capture writes for its wall — empty for `none`. */
export type PlanDeadlineFields =
  | { deadlineSeconds: number; deadlineSource: 'flag' | 'default' }
  | Record<string, never>;

/**
 * What a capture command records about the wall, in one place for the three
 * commands that write a plan: the fields to spread into the report, and
 * whether this run has an EXPLICIT clock for the round tier's purposes
 * (`hasReviewDeadline`, which the tier reads at capture time BEFORE the plan
 * exists — this is the same answer computed from the same inputs).
 *
 * A default wall is written even when the environment carries a deadline:
 * the environment's wins at read time, but a plan that outlives its
 * environment (a `--resume` in a shell that no longer exports it) still has
 * a bound to fall back on.
 */
export function captureDeadline(
  env: NodeJS.ProcessEnv,
  raw: string | undefined,
  size: DiffSize,
): { fields: PlanDeadlineFields; explicit: boolean } {
  const option = validateDeadlineFlag(env, raw);
  const envExplicit = readEnvDeadlineSeconds(env) !== null;
  if (option === 'none') return { fields: {}, explicit: envExplicit };
  if (option === 'default') {
    return {
      fields: {
        deadlineSeconds: DEFAULT_DEADLINE_SECONDS[sizeTier(size)],
        deadlineSource: 'default',
      },
      explicit: envExplicit,
    };
  }
  // Both bars already ruled inside `validateDeadlineFlag`.
  return {
    fields: { deadlineSeconds: option.seconds, deadlineSource: 'flag' },
    explicit: true,
  };
}

/**
 * What a `--resume` inherits: the plan's recorded wall, dated from THIS
 * session's first attempt (the ledger entry, else the plan's mtime), with
 * what is left of it — or that it has run out, in which case the round
 * builder will refuse round 1 and the caller should know before the fan-out
 * is spent. Null when there is nothing to say: no wall recorded, the
 * environment's epoch in force (it bounds the run instead), or no attempt
 * start resolvable.
 */
export function describeResumedWall(
  env: NodeJS.ProcessEnv,
  planPath: string,
  nowMs: number = Date.now(),
): string | null {
  const recorded = readPlanDeadline(planPath, undefined);
  if (recorded === null || envDeadlineInForce(env)) return null;
  const resolved = resolveReviewDeadline(env, planPath);
  if (resolved === null) return null;
  const remaining = Math.floor(resolved.epochSeconds - nowMs / 1000);
  const wall =
    `the plan's ${minutesText(recorded.seconds)}-minute wall ` +
    (recorded.source === 'flag' ? '(its --deadline)' : '(the tier default)');
  // Dated the way `attemptStartMs` dates it: this session's ledger entry
  // when there is one, else the plan's capture.
  const dated =
    currentSessionEntry(planPath, env) !== null
      ? "dated from this session's first attempt"
      : "dated from the plan's capture";
  // What the gates will do — each asked its own question, so the note
  // never claims a refusal a gate would not make (a zero compose floor
  // disables the verify gate entirely, past the wall included) — and
  // nothing about what to do instead. In a skill-driven run this line is
  // read by the orchestrator, which SKILL.md forbids to add `--deadline` or
  // to drop `--resume` (the fresh review it falls through to destroys the
  // worktree the resume just saved); the operator's remedies live in the
  // user docs.
  const verifyRefusedToo = verifyBudgetExhausted(env, nowMs, planPath) !== null;
  const verifyRefused = verifyRefusedToo
    ? ' and the verify builder every shard'
    : '';
  if (remaining <= 0) {
    const ago =
      -remaining < 60
        ? 'just ran out'
        : `ran out ${minutesPhrase(-remaining)} ago`;
    return (
      `${wall} ${ago}, ${dated}: the round builder will refuse every ` +
      `further reverse-audit round${verifyRefused}.`
    );
  }
  // Left, but not enough: the same question the round builder asks for the
  // next build, asked now so the fan-out is not spent on it. Priced like
  // the compose-time waiver — the least any round could cost.
  const refused =
    reverseAuditBudgetExhausted(
      env,
      cheapestRebuildAdmissionSeconds(planPath, 1, env, nowMs),
      nowMs,
      planPath,
    ) !== null;
  return (
    `${wall} has ${minutesPhrase(remaining)} left, ${dated}` +
    (refused
      ? ', which is under the reserve plus the round estimate: the round ' +
        `builder will refuse the next reverse-audit round${verifyRefused}.`
      : verifyRefusedToo
        ? // A reserve override below the compose floor: rounds admitted,
          // shards refused — the one gate that would fire is named.
          '; the verify builder will refuse every shard.'
        : '.')
  );
}

/**
 * Whether the environment's epoch is a clock the gates will honour: a
 * finite, positive `DEADLINE_ENV`. The one predicate for "the env wins",
 * so a note and a gate cannot disagree about a malformed value.
 */
export function envDeadlineInForce(env: NodeJS.ProcessEnv): boolean {
  return readEnvDeadlineSeconds(env) !== null;
}

/** The environment's epoch, well-formed, or null. */
function readEnvDeadlineSeconds(env: NodeJS.ProcessEnv): number | null {
  const raw = env[DEADLINE_ENV];
  if (raw === undefined || raw.trim() === '') return null;
  const deadline = Number(raw);
  if (!Number.isFinite(deadline) || deadline <= 0) return null;
  return deadline;
}

/**
 * The wall the plan itself recorded, if any — what a capture wrote, read
 * back without the environment and without an attempt start. For messages
 * about the plan's own state (the resume note); the gates use
 * `resolveReviewDeadline`.
 */
export function recordedPlanDeadline(
  planPath: string,
): { seconds: number; source: 'flag' | 'default' } | null {
  return readPlanDeadline(planPath, undefined);
}

/** The plan's recorded wall, well-formed, or null — read fail-open. */
function readPlanDeadline(
  planPath: string | undefined,
  plan: unknown,
): { seconds: number; source: 'flag' | 'default' } | null {
  let report = plan;
  if (report === undefined && planPath !== undefined) {
    try {
      report = JSON.parse(readFileSync(planPath, 'utf8')) as unknown;
    } catch {
      return null;
    }
  }
  if (typeof report !== 'object' || report === null) return null;
  const { deadlineSeconds, deadlineSource } = report as {
    deadlineSeconds?: unknown;
    deadlineSource?: unknown;
  };
  if (
    typeof deadlineSeconds !== 'number' ||
    !Number.isFinite(deadlineSeconds) ||
    deadlineSeconds <= 0
  ) {
    return null;
  }
  return {
    seconds: deadlineSeconds,
    source: deadlineSource === 'flag' ? 'flag' : 'default',
  };
}

/**
 * When the CURRENT attempt started, in ms: the run-session ledger's entry
 * for this session — `fetch-pr` appends one at capture and again on a
 * `--resume` from a new session (a killed terminal, a fresh CLI), which is
 * what makes a plan-recorded wall renew for a continuation — else the plan's
 * own mtime, the run epoch every fence keys on. A resume from the SAME
 * session keeps its first entry (the ledger records a session once), so its
 * wall is the first attempt's; sized as the defaults are, that only matters
 * to a run that had already spent it, and the refusal it then meets says so.
 * Null when neither is readable, which reads as "no wall" (fail open).
 */
function attemptStartMs(
  planPath: string,
  env: NodeJS.ProcessEnv,
): number | null {
  // Whole milliseconds: `mtimeMs` is a float rendering of a nanosecond
  // stamp, and a microsecond short of the intended instant would floor a
  // whole second off the remaining time exactly at the admission boundary.
  const session = currentSessionEntry(planPath, env);
  if (session !== null) return Math.round(session.atMs);
  try {
    return Math.round(statSync(planPath).mtimeMs);
  } catch {
    return null;
  }
}

/** Where a resolved deadline came from. */
export interface ResolvedDeadline {
  /** Unix seconds at which the wall stands. */
  epochSeconds: number;
  /** The wall's length, when the plan recorded it; absent for an env epoch. */
  deadlineSeconds?: number;
}

/**
 * The deadline every gate and the round tier read, or null when there is
 * none — the ONE resolver, so the gates, the tier and the capture commands
 * cannot drift on where the wall comes from. Precedence: the environment's
 * epoch (CI's kill, enforced from outside); else the plan's recorded wall
 * added to the current attempt's start; else nothing. Each source fails
 * OPEN on a malformed value, exactly as the env-only read always did.
 *
 * `plan` is the already-parsed report when the caller holds one (the
 * `agent-prompt` builders do); given only `planPath` the plan is read here.
 */
export function resolveReviewDeadline(
  env: NodeJS.ProcessEnv,
  planPath?: string,
  plan?: unknown,
): ResolvedDeadline | null {
  const fromEnv = readEnvDeadlineSeconds(env);
  if (fromEnv !== null) {
    return { epochSeconds: fromEnv };
  }
  if (planPath === undefined && plan === undefined) return null;
  const recorded = readPlanDeadline(planPath, plan);
  if (recorded === null) return null;
  const start = planPath === undefined ? null : attemptStartMs(planPath, env);
  if (start === null) return null;
  return {
    epochSeconds: start / 1000 + recorded.seconds,
    deadlineSeconds: recorded.seconds,
  };
}

/**
 * The deadline epoch both gates read, or null — `resolveReviewDeadline`'s
 * epoch, kept as the name the gates always used.
 */
function readDeadlineSeconds(
  env: NodeJS.ProcessEnv,
  planPath?: string,
  plan?: unknown,
): number | null {
  return resolveReviewDeadline(env, planPath, plan)?.epochSeconds ?? null;
}

/**
 * Does this run have an EXPLICIT clock?
 *
 * The budget's huge-diff round reduction is a *finishability* ruling — five
 * ~90-minute rounds do not fit a six-hour CI ceiling — and a ruling about
 * fitting inside a wall is meaningless where there is no wall. This is how
 * the `agent-prompt` readers ask (the capture commands ask `captureDeadline`,
 * which knows the flag before the plan exists), and it reads the environment
 * and the plan through the same two readers the gates resolve from, so "has
 * a deadline" and "the gate will enforce a deadline" cannot come apart on a
 * malformed value. It does not need the attempt's start: whether the clock
 * is explicit is a property of where it came from, not of when.
 *
 * The DEFAULT wall answers no here, on purpose. It is a liveness bound the
 * round gate enforces from inside, sized above a healthy run's spend; the
 * reduction was sized against a kill from outside that costs the whole
 * review. Letting the default flip the tier would cut every local huge run
 * from five rounds to three at plan time — the one place recall matters
 * most — to fit a wall that only a wedged run reaches. An explicit clock
 * (the environment's, or `--deadline <minutes>`) flips it as before.
 *
 * The env, not `process.env`, for the reason every other function in this
 * file takes it: a test must be able to ask the question without editing
 * the process it runs in.
 */
export function hasReviewDeadline(
  env: NodeJS.ProcessEnv,
  planPath?: string,
  plan?: unknown,
): boolean {
  if (readEnvDeadlineSeconds(env) !== null) return true;
  if (planPath === undefined && plan === undefined) return false;
  return readPlanDeadline(planPath, plan)?.source === 'flag';
}

/**
 * A non-negative seconds override from `env[key]`, or `fallback`. `>= 0`
 * (not `> 0`) is deliberate: 0 is a documented escape hatch on both gates.
 * A missing or malformed value falls back — never a silent zero.
 */
function readNonNegativeSeconds(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
): number {
  const raw = env[key];
  if (raw !== undefined && raw.trim() !== '') {
    const v = Number(raw);
    if (Number.isFinite(v) && v >= 0) return v;
  }
  return fallback;
}

/**
 * Decide whether another reverse-audit round still fits the review's time
 * budget: the remaining time must cover the round being admitted AND the
 * tail after it. Returns `null` when it does — or when no (well-formed)
 * deadline resolves at all: no epoch in the environment and no wall in the
 * plan (a capture told `--deadline none`, or a plan older than the field).
 */
// The round price handed in is `expectedAdmissionSeconds`', whose last
// span is open-ended (measured admission-to-now): a round genuinely in flight
// for that long costs that long, and so does an idle gap inside a live
// attempt — a paused session, a provider stall — which is charged as work.
// Deliberate worst-case pricing (see `costliestSpanSeconds`); now that every
// local run has a wall it is the local run's exposure too, and the refusal
// message names the priced round so a reader can see when that is the cause.
export function reverseAuditBudgetExhausted(
  env: NodeJS.ProcessEnv,
  roundCostSeconds: number,
  nowMs: number = Date.now(),
  planPath?: string,
  plan?: unknown,
): BudgetExhausted | null {
  const resolved = resolveReviewDeadline(env, planPath, plan);
  if (resolved === null) return null;
  const deadline = resolved.epochSeconds;
  // 0 is the escape hatch that shrinks the requirement to the round estimate
  // alone, keeping only the refusal of a round that cannot finish at all.
  // A plan-recorded wall prices its tail from its own length, the way the
  // workflow scales the reserve for the budget it exports; the env override
  // still wins, and an env deadline keeps the constant the workflow scaled.
  const reserve = readNonNegativeSeconds(
    env,
    RESERVE_ENV,
    resolved.deadlineSeconds === undefined
      ? DEFAULT_RESERVE_SECONDS
      : planReserveSeconds(resolved.deadlineSeconds, env),
  );

  const remainingSeconds = Math.floor(deadline - nowMs / 1000);
  if (remainingSeconds >= reserve + roundCostSeconds) return null;
  return {
    remainingSeconds,
    reserveSeconds: reserve,
    expectedRoundSeconds: roundCostSeconds,
  };
}

export interface ComposeFloorExhausted {
  /** Whole seconds until the deadline; can be negative when already past. */
  remainingSeconds: number;
  /** The compose floor the remaining time failed to clear. */
  composeFloorSeconds: number;
}

/**
 * Decide whether a verification shard still fits before the compose floor:
 * the deterministic backstop that keeps the terminal round's verification
 * from consuming the time compose-review and submission need. Returns
 * `null` when a verify build may proceed — or when no deadline resolves
 * (neither environment nor plan), so the gate is inert exactly where the
 * reverse-audit gate is.
 *
 * This fires only when the reserve has already been spent down into the
 * compose floor — the reverse-audit gate keeps `reserve` (which includes
 * this floor) ahead of the last round, so a healthy run never reaches it.
 * It is the cover for the one span the reserve cannot bound: a terminal
 * verification whose cost the finding set made larger than the reserve
 * planned for.
 */
export function verifyBudgetExhausted(
  env: NodeJS.ProcessEnv,
  nowMs: number = Date.now(),
  planPath?: string,
  plan?: unknown,
): ComposeFloorExhausted | null {
  const deadline = readDeadlineSeconds(env, planPath, plan);
  if (deadline === null) return null;
  const floor = readNonNegativeSeconds(
    env,
    COMPOSE_FLOOR_ENV,
    DEFAULT_COMPOSE_FLOOR_SECONDS,
  );

  // A zero floor disables the gate ENTIRELY — the documented escape hatch.
  // Return before the comparison below: past the deadline `remainingSeconds`
  // is negative, and a comparison-only check would fire the "disabled" gate
  // exactly when it was asked to stand down.
  if (floor <= 0) return null;

  const remainingSeconds = Math.floor(deadline - nowMs / 1000);
  // STRICTLY greater: the floor is the bare time compose and submit need,
  // with nothing to spare. At exactly the floor, admitting a verifier and
  // letting it do any work crosses below it — so equality refuses, unlike
  // the reverse-audit reserve (which carries its own margin and admits at
  // exact cover).
  if (remainingSeconds > floor) return null;
  return { remainingSeconds, composeFloorSeconds: floor };
}

/**
 * The stderr line the verify gate prints on refusal — a termination rule
 * for the verification pass, not an error, spelled so the orchestrator
 * composes now rather than re-attempting the build.
 */
export function verifyBudgetMessage(spent: ComposeFloorExhausted): string {
  const minutesLeft = Math.max(0, Math.floor(spent.remainingSeconds / 60));
  const floorMinutes = Math.round(spent.composeFloorSeconds / 60);
  return (
    `VERIFY BUDGET: ${minutesLeft} minute(s) remain before this review's ` +
    `deadline — at or below the ${floorMinutes}-minute floor compose-review and ` +
    `submission need, so no verification shard will be built. This is a ` +
    `termination rule, not an error: do not rebuild the verifier. Proceed ` +
    `to Step 6 NOW and compose. Findings still carrying \`— [unverified]\` ` +
    `keep that tag: compose-review caps the verdict on it and never treats ` +
    `an unverified finding as a confirmed blocker — everything earlier ` +
    `rounds confirmed still posts. A review that stops verifying here ` +
    `reports what it proved; one that keeps verifying past this floor is ` +
    `killed before it posts anything.`
  );
}

export interface BudgetStop {
  /**
   * Which termination wrote this marker: the time budget (the reverse-audit
   * loop ran out of clock) or the round cap (it ran its full allotted
   * rounds without converging). `compose-review` picks the disclosure text
   * by this; an absent value reads as `time-budget` for back-compat.
   */
  cause?: 'time-budget' | 'round-cap';
  /** The round cap, when `cause` is `round-cap` — what `compose-review`
   * re-derives the disclosure from, the way it uses `round` for a time stop. */
  cap?: number;
  /** The exact `unreviewedDimensions` entry, composed here so the text that
   * caps the verdict is this module's in both channels. */
  entry: string;
  /** The Chinese pair of `entry` — the posted body is bilingual. */
  entryZh: string;
  round: number | null;
  remainingSeconds: number;
  reserveSeconds: number;
  atMs: number;
}

/**
 * The phrase the budget-stop entry is spelled with — interpolated into the
 * disclosure below, so a reword changes every rendering in one place.
 *
 * NOT a dedup key: `compose-review` once spliced relayed copies by this
 * substring, and the phrase alone also matched genuine free-form
 * line-coverage disclosures that merely mention the budget — those were
 * silently dropped from the posted body. The splice now keys on the FULL
 * canonical entry text (`budgetStopEntry`/`budgetStopEntryZh`), so a
 * phrase-only relay is no longer deduped: it renders beside the structural
 * stop line, which is the honest outcome for text the machinery did not
 * mint.
 */
export const BUDGET_STOP_PHRASE = 'review time budget';
/** The Chinese pair, spelled into `budgetStopEntryZh`. Same non-dedup-key
 *  status as the English phrase above: the splice reads the full canonical
 *  entry in BOTH languages (a relayed Chinese entry checked against only
 *  the English text once survived and double-rendered), never the bare
 *  phrase. */
export const BUDGET_STOP_PHRASE_ZH = '评审时间预算';

/**
 * The disclosure as structural parts, both languages: compose-review renders
 * it through the same bilingual coverage path as every other structural gap.
 * The entry texts below are these parts joined, never the other way around.
 */
export function budgetStopDisclosure(round: number | undefined): {
  subject: string;
  reason: string;
  subjectZh: string;
  reasonZh: string;
} {
  const which = round !== undefined ? `round ${round}` : 'the next round';
  const whichZh = round !== undefined ? `第 ${round} 轮` : '下一轮';
  return {
    subject: 'reverse audit',
    reason: `stopped before ${which} by the ${BUDGET_STOP_PHRASE}`,
    subjectZh: '反向审计',
    reasonZh: `${BUDGET_STOP_PHRASE_ZH}不足，未能开始${whichZh}`,
  };
}

/** The disclosure entry, spelled once for the marker AND the stderr message. */
export function budgetStopEntry(round: number | undefined): string {
  const d = budgetStopDisclosure(round);
  return `${d.subject} — ${d.reason}`;
}

/** The Chinese pair of `budgetStopEntry` — the marker carries both. */
export function budgetStopEntryZh(round: number | undefined): string {
  const d = budgetStopDisclosure(round);
  return `${d.subjectZh}——${d.reasonZh}`;
}

/**
 * The phrase the round-cap entry is spelled with — the cap analogue of
 * `BUDGET_STOP_PHRASE`, and like it NOT a dedup key: `compose-review`
 * splices relays by the full canonical entry text, never this substring.
 */
export const ROUND_CAP_PHRASE = 'reverse-audit round cap';
/** The Chinese pair, spelled into the zh entry — same non-dedup-key status. */
export const ROUND_CAP_PHRASE_ZH = '反审轮数上限';

/**
 * The round-cap disclosure as structural parts, both languages — the
 * analogue of `budgetStopDisclosure` for a loop that ran its full allotted
 * rounds without converging.
 */
export function roundCapStopDisclosure(cap: number): {
  subject: string;
  reason: string;
  subjectZh: string;
  reasonZh: string;
} {
  return {
    subject: 'reverse audit',
    reason: `did not converge within the ${ROUND_CAP_PHRASE} of ${cap}`,
    subjectZh: '反向审计',
    reasonZh: `在 ${cap} 轮的${ROUND_CAP_PHRASE_ZH}内未收敛`,
  };
}

/** The round-cap entry, spelled once for the marker AND the stderr message. */
export function roundCapStopEntry(cap: number): string {
  const d = roundCapStopDisclosure(cap);
  return `${d.subject} — ${d.reason}`;
}

/** The Chinese pair of `roundCapStopEntry`. */
export function roundCapStopEntryZh(cap: number): string {
  const d = roundCapStopDisclosure(cap);
  return `${d.subjectZh}——${d.reasonZh}`;
}

/**
 * Persist a round-cap refusal beside the prompt records, so
 * `compose-review` caps the verdict on a loop that ran its full rounds
 * without converging — without depending on the orchestrator to relay the
 * entry. Same marker file and same swallow-on-write-error discipline as
 * `writeBudgetStop`; only one stop fires per run, whichever refusal comes
 * first — the same-run guard below enforces it, so a retry-past-cap after a
 * time-budget stop cannot flip the recorded cause.
 */
export function writeRoundCapStop(
  planPath: string,
  cap: number,
  round: number | undefined,
  nowMs: number = Date.now(),
): void {
  try {
    // First refusal wins: a same-run marker already on disk (its run-epoch
    // fence in `readBudgetStop` excludes previous runs') is left untouched,
    // so a time-budget stop followed by a retry that the cap then refuses
    // does not post two contradictory stop disclosures.
    if (readBudgetStop(planPath) !== null) return;
    const dir = promptRecordDir(planPath);
    mkdirSync(dir, { recursive: true });
    const stop: BudgetStop = {
      cause: 'round-cap',
      cap,
      entry: roundCapStopEntry(cap),
      entryZh: roundCapStopEntryZh(cap),
      round: round ?? null,
      remainingSeconds: 0,
      reserveSeconds: 0,
      atMs: nowMs,
    };
    writeFileSync(join(dir, STOP_FILE), JSON.stringify(stop, null, 2));
  } catch {
    // Refusing is the load-bearing half; the stderr entry still carries it.
  }
}

/**
 * Persist the refusal beside the prompt records, where `compose-review`
 * reads it back and synthesizes the verdict-capping disclosure without
 * depending on the orchestrator to relay a sentence. Write errors are
 * swallowed: the stderr instruction still carries the entry, and a gate
 * that cannot write must still refuse. First refusal wins here too — a
 * same-run marker already on disk is left untouched.
 */
export function writeBudgetStop(
  planPath: string,
  spent: BudgetExhausted,
  round: number | undefined,
  nowMs: number = Date.now(),
): void {
  try {
    if (readBudgetStop(planPath) !== null) return;
    const dir = promptRecordDir(planPath);
    mkdirSync(dir, { recursive: true });
    const stop: BudgetStop = {
      entry: budgetStopEntry(round),
      entryZh: budgetStopEntryZh(round),
      round: round ?? null,
      remainingSeconds: spent.remainingSeconds,
      reserveSeconds: spent.reserveSeconds,
      atMs: nowMs,
    };
    writeFileSync(join(dir, STOP_FILE), JSON.stringify(stop, null, 2));
  } catch {
    // See above: refusing is the load-bearing half.
  }
}

/**
 * The budget-stop marker on disk, whichever run wrote it — shape-checked,
 * never fenced. A marker without a string `entry` and numeric `atMs` cannot
 * prove what it is and reads as none; only this module writes markers, and
 * it always dates them.
 *
 * The verdict consumers read through the fenced `readBudgetStop` below;
 * this unfenced read exists for the one consumer whose purpose is the
 * OPPOSITE of the fence — cleanup's retention, where a previous run's
 * marker is exactly the evidence to keep (#9213 on #9206).
 */
export function readBudgetStopUnfenced(planPath: string): BudgetStop | null {
  try {
    const raw = readFileSync(
      join(promptRecordDir(planPath), STOP_FILE),
      'utf8',
    );
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as BudgetStop).entry !== 'string' ||
      typeof (parsed as BudgetStop).atMs !== 'number'
    ) {
      return null;
    }
    return parsed as BudgetStop;
  } catch {
    return null;
  }
}

/**
 * The budget-stop marker, if THIS RUN wrote one. Unreadable → null; so is a
 * marker older than the plan's own capture — a previous run's refusal, left
 * behind by a kill before cleanup, must not cap a verdict on a stop that
 * did not happen in this run (see `runEpochMs`).
 */
export function readBudgetStop(planPath: string): BudgetStop | null {
  const stop = readBudgetStopUnfenced(planPath);
  if (stop === null || stop.atMs < runEpochMs(planPath)) return null;
  return stop;
}

/**
 * Remove THIS RUN's stop marker beside the prompt records. Called when the
 * loop reaches a clean end that outranks an earlier same-run refusal — a
 * CONVERGED exit after an over-cap round was refused: the marker would
 * otherwise survive (nothing else unlinks it) and cap a verdict the audit
 * legitimately converged. A marker a PREVIOUS run wrote is left alone: a
 * converged RE-REVIEW must not unlink the very evidence the next cleanup
 * keys its retention on (#9213 on #9206) — the verdict side is already
 * safe from it (the fenced reader drops it), so keeping it costs nothing.
 * An undateable marker cannot prove it belongs to this run and stays too.
 * Missing file and unlink errors are swallowed — the file was the thing to
 * be rid of.
 */
export function clearBudgetStop(planPath: string): void {
  try {
    const stop = readBudgetStopUnfenced(planPath);
    if (stop === null || stop.atMs < runEpochMs(planPath)) return;
    rmSync(join(promptRecordDir(planPath), STOP_FILE), { force: true });
  } catch {
    // Best-effort: a marker we could not remove still only caps a verdict,
    // never corrupts one, and the converged stderr is the load-bearing half.
  }
}

/**
 * Remove the admission stamps beside the prompt records. Called by the
 * `--resume` path in `fetch-pr` (unless a round-cap marker stands): on a
 * SAME-session resume the pricers still read the interrupted attempt's
 * stamps (`attemptStamps` scopes by the session's ledger entry, and the
 * session is the same), and the span from its last stamp to the
 * continuation's first admission contains the death gap and the retry
 * backoff, which would price a "round" at hours and refuse the next round;
 * a new session prices from its own stamps regardless, so there the clear
 * is belt-and-braces. Without stamps the gate falls back to its
 * conservative constant — the failure direction is an early stop with a
 * disclosure, never a kill-before-compose. Errors are swallowed like
 * `clearBudgetStop`'s.
 */
export function clearRoundStamps(planPath: string): void {
  try {
    rmSync(join(promptRecordDir(planPath), STAMPS_FILE), { force: true });
  } catch {
    // Best-effort: stale stamps only make the gate MORE conservative.
  }
}

/**
 * The refusal, spelled as the termination rule it is. Printed to stderr by
 * `agent-prompt` alongside exit code 4; the disclosure sentence matches the
 * `budget-stop.json` marker byte for byte, so both channels cap the verdict
 * with one text.
 */
export function reverseAuditBudgetMessage(
  spent: BudgetExhausted,
  round: number | undefined,
): string {
  const minutesLeft = Math.max(0, Math.floor(spent.remainingSeconds / 60));
  const reserveMinutes = Math.round(spent.reserveSeconds / 60);
  const roundMinutes = Math.round(spent.expectedRoundSeconds / 60);
  const which = round !== undefined ? `round ${round}` : 'the next round';
  return (
    `BUDGET: ${minutesLeft} minute(s) remain before this review's deadline — ` +
    `not enough for the ~${roundMinutes}-minute round being asked for plus ` +
    `the ${reserveMinutes}-minute reserve kept for its verification, ` +
    `compose-review and submission — so no further reverse-audit round will ` +
    `be built. This is the loop's termination rule, not an error: do not ` +
    `rebuild ${which} and do not relaunch auditors. A budget-stop marker has ` +
    `been recorded and compose-review will disclose it and cap the verdict ` +
    `itself; also add exactly this entry to unreviewedDimensions so the ` +
    `terminal report says it too — ` +
    `\`${budgetStopEntry(round)}\` — ` +
    `and proceed to Step 6. Verify the last round's findings ONLY through ` +
    `\`agent-prompt --role verify\` (never a hand-rolled agent) — it is gated ` +
    `on the compose floor and will refuse once too little time remains, ` +
    `leaving any still-\`[unverified]\` findings tagged for compose-review to ` +
    `cap; when the deadline is within that floor, stop waiting on any ` +
    `verifier batch still out and compose with the tags in hand. Do NOT ` +
    `re-verify findings already confirmed in earlier rounds, and do NOT ` +
    `invent a fresh re-verification pass. Then compose and submit — a ` +
    `review that stops here still reports everything it proved; a review ` +
    `that runs past its deadline is killed holding all of it.`
  );
}
