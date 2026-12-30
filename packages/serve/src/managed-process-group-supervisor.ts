/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import type { Writable } from 'node:stream';
import {
  ManagedChildRunProcess,
  type ChildRunSpawnSpec,
  type ChildRunStarter,
  type ChildRunUnit,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import { getShellConfiguration } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import {
  processGroupLiveness,
  signalProcessGroup,
  type ManagedRuntimeLedger,
} from './managed-runtime-ledger.js';

/**
 * Waits for one line on fd 3 and then becomes the command, so the exit code
 * and the signal are those of the command. Without the line, because the
 * worker could not record the group or is gone, the command never runs. `-p`
 * keeps this shell from sourcing BASH_ENV, which the command's own shell does.
 */
const GATE = 'IFS= read -r go <&3 || exit 125; exec 3<&-; exec "$0" "$@"';

const KILL_PROOF_TIMEOUT_MS = 5_000;
const EMPTY_POLL_MS = 250;
/** How often a leaderless group is dated again. Each check runs `ps`. */
const DATE_INTERVAL_MS = 5_000;
/** A group id is not reused so soon after the group was seen alive. */
const WITNESS_MS = 3_000;

/** The process group of one run, named in the worker's ledger. */
class ProcessGroupUnit implements ChildRunUnit {
  private gone = false;
  private witnessedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly ledger: ManagedRuntimeLedger,
    private readonly pgid: number,
    private readonly callId: string,
    private readonly child: ChildProcess,
  ) {
    child.once('exit', () => {
      this.witnessedAt = performance.now();
    });
  }

  private get leaderHeld(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  /** Whether the id still names this run's group, without asking `ps`. */
  private get witnessed(): boolean {
    return this.leaderHeld || performance.now() - this.witnessedAt < WITNESS_MS;
  }

  /** Not before Node has reaped the leader: only then is its exit known. */
  empty(): boolean {
    if (this.leaderHeld) return false;
    if (this.gone) return true;
    if (processGroupLiveness(this.pgid) === 'gone') this.gone = true;
    else if (this.witnessed) this.witnessedAt = performance.now();
    return this.gone;
  }

  remove(): void {
    this.ledger.prune();
  }

  async waitForEmpty(
    timeoutMs: number,
    stopped?: () => boolean,
  ): Promise<boolean> {
    const deadline = performance.now() + timeoutMs;
    let dateAt = 0;
    while (!this.empty()) {
      if (stopped?.()) return false;
      const now = performance.now();
      if (!this.leaderHeld && (now >= deadline || now >= dateAt)) {
        dateAt = now + DATE_INTERVAL_MS;
        // Only this finds a group of which nothing but zombies is left.
        this.gone =
          (await this.ledger.waitForGroupExit(this.pgid, 0)) === 'gone';
        if (this.gone) return true;
        this.date();
      }
      if (now >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, EMPTY_POLL_MS));
    }
    return true;
  }

  /**
   * The ledger recognizes a group by a member that is as old as its record.
   * Without the leader every member can be younger, so the record is renewed
   * while this worker still knows the group.
   */
  private date(): void {
    if (!this.witnessed) return;
    try {
      this.record();
    } catch {
      // The ledger keeps the older record and remembers the failure.
    }
  }

  record(): void {
    this.ledger.addGroup({
      pgid: this.pgid,
      callId: this.callId,
      startedAt: Date.now(),
    });
  }

  async terminate(graceMs: number): Promise<void> {
    for (const [signal, waitMs] of [
      ['SIGTERM', graceMs],
      ['SIGKILL', KILL_PROOF_TIMEOUT_MS],
    ] as const) {
      if (this.empty()) return;
      if (!this.witnessed) {
        this.gone =
          (await this.ledger.stopWitnessedGroup(
            this.pgid,
            KILL_PROOF_TIMEOUT_MS,
          )) === 'gone';
        return;
      }
      signalProcessGroup(this.pgid, signal);
      if (await this.waitForEmpty(waitMs)) return;
    }
  }
}

/**
 * Supervises background commands on a worker without a cgroup. A command that
 * leaves its process group is not found; see
 * docs/design/2026-12-30-managed-external-background-work.md.
 */
export class ManagedProcessGroupSupervisor implements ChildRunStarter {
  constructor(private readonly ledger: ManagedRuntimeLedger) {}

  async start(spec: ChildRunSpawnSpec): Promise<ManagedChildRunProcess> {
    const child = spawn(
      getShellConfiguration().executable,
      ['-p', '-c', GATE, spec.executable, ...spec.args],
      {
        cwd: spec.cwd,
        env: spec.env,
        stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
        detached: true,
      },
    );
    child.stdout?.on('data', (chunk: Buffer) => spec.onOutput('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => spec.onOutput('stderr', chunk));
    const gate = child.stdio[3] as Writable;
    gate.on('error', () => undefined);
    await once(child, 'spawn');
    const unit = new ProcessGroupUnit(
      this.ledger,
      child.pid!,
      spec.unitName,
      child,
    );
    try {
      unit.record();
    } catch (error) {
      gate.destroy();
      throw error;
    }
    const run = new ManagedChildRunProcess(spec.unitName, unit, child);
    gate.end('\n');
    return run;
  }
}
