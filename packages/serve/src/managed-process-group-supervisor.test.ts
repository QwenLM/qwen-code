/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedChildRunProcess } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import { ManagedProcessGroupSupervisor } from './managed-process-group-supervisor.js';
import {
  ManagedRuntimeLedger,
  processGroupLiveness,
  processNamespace,
} from './managed-runtime-ledger.js';

describe.skipIf(process.platform === 'win32')(
  'ManagedProcessGroupSupervisor',
  () => {
    let directory: string;
    let ledger: ManagedRuntimeLedger;
    let output: string;
    const runs: ManagedChildRunProcess[] = [];

    beforeEach(() => {
      directory = mkdtempSync(path.join(os.tmpdir(), 'qwen-group-'));
      output = '';
      ledger = createLedger('ledger.json');
    });

    afterEach(async () => {
      for (const run of runs.splice(0)) await run.terminate(0);
      rmSync(directory, { recursive: true, force: true });
    });

    function createLedger(name: string): ManagedRuntimeLedger {
      return ManagedRuntimeLedger.create({
        workFile: path.join(directory, name),
        worker: {
          pid: process.pid,
          pgid: process.pid,
          groupOwned: false,
          incarnation: 'incarnation-1',
          startedAt: Date.now(),
          uptimeMs: os.uptime() * 1000,
          namespace: processNamespace(),
        },
      });
    }

    async function start(command: string, env: NodeJS.ProcessEnv = {}) {
      const run = await new ManagedProcessGroupSupervisor(ledger).start({
        unitName: 'qwen-bg-call-1',
        executable: 'bash',
        args: ['-c', command],
        env: { PATH: process.env['PATH'], ...env },
        cwd: directory,
        onOutput: (_stream, chunk) => {
          output += chunk.toString();
        },
      });
      runs.push(run);
      return run;
    }

    it('runs a command that is not a shell', async () => {
      const run = await new ManagedProcessGroupSupervisor(ledger).start({
        unitName: 'qwen-bg-call-1',
        executable: '/usr/bin/env',
        args: ['bash', '-c', 'echo "$0 $1"; exit 7', 'isolated', 'two words'],
        env: { PATH: process.env['PATH'] },
        cwd: directory,
        onOutput: (_stream, chunk) => {
          output += chunk.toString();
        },
      });
      runs.push(run);

      await exit(run);
      expect(await run.settleOnEmpty()).toEqual({
        exitCode: 7,
        exitSignal: null,
      });
      expect(output).toBe('isolated two words\n');
    });

    const exit = (run: ManagedChildRunProcess) =>
      vi.waitFor(() => expect(run.exited).toBe(true), { timeout: 10_000 });

    it('reports the exit code of the command and forgets its group', async () => {
      const run = await start('echo out; exit 3');
      expect(ledger.outstandingGroups()).toMatchObject([
        { pgid: run.child.pid, callId: 'qwen-bg-call-1' },
      ]);
      await exit(run);
      expect(await run.settleOnEmpty()).toEqual({
        exitCode: 3,
        exitSignal: null,
      });
      expect(output).toBe('out\n');
      expect(ledger.outstandingGroups()).toEqual([]);
    });

    it('reports the signal that ended the command', async () => {
      const run = await start('kill -KILL $$');
      await exit(run);
      expect(await run.settleOnEmpty()).toEqual({
        exitCode: null,
        exitSignal: 'SIGKILL',
      });
    });

    it('sources BASH_ENV once, for the command only', async () => {
      const script = path.join(directory, 'env.sh');
      writeFileSync(script, 'echo sourced\n');
      const run = await start('echo "$BASH_ENV"', { BASH_ENV: script });
      await exit(run);
      await run.settleOnEmpty();
      expect(output).toBe(`sourced\n${script}\n`);
    });

    it('never runs a command that the ledger could not record', async () => {
      vi.spyOn(ledger, 'addGroup').mockImplementationOnce(() => {
        throw new Error('disk full');
      });
      const marker = path.join(directory, 'ran');
      await expect(start(`touch ${marker}`)).rejects.toThrow('disk full');
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(existsSync(marker)).toBe(false);
    });

    it('rejects a start whose directory is missing', async () => {
      directory = path.join(directory, 'missing');
      await expect(start('true')).rejects.toThrow('ENOENT');
      expect(ledger.outstandingGroups()).toEqual([]);
    });

    it('stays alive while a child remains in the group, and stops it', async () => {
      const run = await start('sleep 60 & echo $!');
      await exit(run);
      const settled = run.settleOnEmpty();
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(processGroupLiveness(run.child.pid!)).toBe('alive');
      expect(ledger.outstandingGroups()).toHaveLength(1);
      expect(await run.terminate(5_000)).toEqual({
        exitCode: 0,
        exitSignal: null,
      });
      expect(await settled).toEqual({ exitCode: 0, exitSignal: null });
      expect(processGroupLiveness(run.child.pid!)).toBe('gone');
      expect(ledger.outstandingGroups()).toEqual([]);
    });

    it('kills a command that ignores SIGTERM after the grace time', async () => {
      const run = await start(
        "trap '' TERM; echo ready; while :; do sleep 1; done",
      );
      await vi.waitFor(() => expect(output).toBe('ready\n'));
      expect(await run.terminate(300)).toEqual({
        exitCode: null,
        exitSignal: 'SIGKILL',
      });
      expect(ledger.outstandingGroups()).toEqual([]);
    });

    it('dates a group again when its first process has ended', async () => {
      const run = await start('sleep 60 & sleep 0.2');
      const before = ledger.outstandingGroups()[0]!.startedAt;
      await exit(run);
      void run.settleOnEmpty();
      await vi.waitFor(() =>
        expect(ledger.outstandingGroups()[0]!.startedAt).toBeGreaterThan(
          before,
        ),
      );
    });

    it('leaves a ledger from which the next worker stops the group', async () => {
      const run = await start('sleep 60 & sleep 0.2');
      await exit(run);
      void run.settleOnEmpty();
      const saved = JSON.parse(
        readFileSync(path.join(directory, 'ledger.json'), 'utf8'),
      );
      // The worker that wrote it is gone, as after a kill.
      const dead = spawnSync('true').pid;
      const left = path.join(directory, 'left.json');
      writeFileSync(
        left,
        JSON.stringify({ ...saved, worker: { ...saved.worker, pid: dead } }),
      );
      expect(await ManagedRuntimeLedger.settlePredecessor(left)).toBe(true);
      expect(processGroupLiveness(run.child.pid!)).toBe('gone');
      expect(existsSync(left)).toBe(false);
    });
  },
);
