/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs, { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { LocalShellCaptureRequest } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-result-session.js';
import { formatRecordArtifactReminder } from '@qwen-code/qwen-code-core/tools/artifact/workspace-auto-record.js';
import { isPdftotextAvailable } from '@qwen-code/qwen-code-core/utils/pdf.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import type { AnyDeclarativeTool } from '@qwen-code/qwen-code-core/tools/tools.js';
import {
  unregisterSessionModel,
  unregisterSessionProjectDir,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import {
  parseManagedCsiBoot,
  ManagedCsiAckRequestError,
  parseManagedCsiAckRequest,
  type ManagedCsiAckRequest,
  type ManagedCsiAckResponse,
  type ManagedCsiBoot,
  type ManagedCsiPodIdentity,
} from './managed-csi-envelope.js';
import { ManagedHookRuntime } from './managed-hook-runtime.js';
import { ManagedMcpRuntime } from './managed-mcp-runtime.js';
import { ManagedRuntimeFileHistory } from './managed-runtime-file-history.js';
import {
  ManagedRuntimeLedger,
  processGroupLiveness,
  queryProcessTable,
  testInternals as ledgerTestInternals,
} from './managed-runtime-ledger.js';
import {
  ManagedMcpToolUnknownError,
  ManagedToolConflictError,
  ManagedToolExecutor,
  ManagedToolInvalidError,
  ManagedToolUnavailableError,
  createManagedToolSet,
  relativizeGlobText,
  type ManagedShellCapturePublisher,
  type ManagedShellCaptureSink,
  type ManagedToolReference,
  type ManagedToolResultPayload,
  type ManagedToolSet,
} from './managed-runtime-tool-executor.js';

vi.mock(
  '@qwen-code/qwen-code-core/utils/runtimeFetchOptions.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/runtimeFetchOptions.js')
      >();
    return {
      ...actual,
      loadUndici: async () => ({
        ...(await actual.loadUndici()),
        fetch: globalThis.fetch,
      }),
    };
  },
);

// Records each call into the Bash parser module so a test can pin a Shell
// path that should never load the parser. Calls pass through unchanged.
const bashParserCalls = vi.hoisted(() => [] as string[]);
vi.mock(
  '@qwen-code/qwen-code-core/utils/shellAstParser.js',
  async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return Object.fromEntries(
      Object.entries(actual).map(([name, value]) => [
        name,
        typeof value === 'function'
          ? (...args: unknown[]) => {
              bashParserCalls.push(name);
              return (value as (...callArgs: unknown[]) => unknown)(...args);
            }
          : value,
      ]),
    );
  },
);

// A long-running foreground command the Shell tool admits: a bare
// `sleep N` trips its standalone-sleep refusal long before the budget.
const LONG_RUN = `"${process.execPath}" -e 'setInterval(()=>{},1000)'`;

// The evidence contract of a cancelled Shell is a POSIX process-group one.
describe.skipIf(process.platform === 'win32')(
  'ManagedToolExecutor physical stop',
  () => {
    let workspace: string;
    let ledgerFile: string;
    let ledger: ManagedRuntimeLedger;
    const strayGroups = new Set<number>();

    beforeEach(async () => {
      workspace = await mkdtemp(path.join(tmpdir(), 'qwen-m5c-exec-'));
      ledgerFile = path.join(workspace, 'runtime', 'ledger.json');
      ledger = ManagedRuntimeLedger.create({
        workFile: ledgerFile,
        worker: {
          pid: process.pid,
          pgid: process.pid,
          incarnation: 'inc-1',
          startedAt: Date.now(),
        },
      });
    });

    afterEach(async () => {
      for (const pgid of strayGroups) {
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {
          // gone already
        }
      }
      strayGroups.clear();
      await rm(workspace, { recursive: true, force: true });
    });

    function reference(callId: string, input: unknown): ManagedToolReference {
      return {
        sessionId: 'session-b',
        promptId: 'prompt-1',
        callId,
        argsDigest: `sha256:${managedToolDigest(
          input as Record<string, unknown>,
        )}`,
      };
    }

    function executor(groupEvidenceTimeoutMs = 1_000): ManagedToolExecutor {
      return ManagedToolExecutor.forWorkspace(workspace, 'session-b', {
        ledger,
        groupEvidenceTimeoutMs,
      });
    }

    async function recordedGroup(): Promise<number> {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const outstanding = ledger.outstandingGroups();
        if (outstanding.length > 0) return outstanding[0]!.pgid;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('No Shell process group reached the ledger.');
    }

    it('records a Shell group on disk before the call can settle', async () => {
      const exec = executor();
      const input = {
        command: `sleep 0.2`,
        description: 'short sleeper',
      };
      const running = exec.execute(
        reference('call-1', input),
        'run_shell_command',
        input,
      );
      const pgid = await recordedGroup();
      strayGroups.add(pgid);
      // Durable for a crash sweep while the call is still running.
      const onDisk = JSON.parse(readFileSync(ledgerFile, 'utf8')) as {
        groups: Array<{ pgid: number }>;
      };
      expect(onDisk.groups.map((group) => group.pgid)).toContain(pgid);

      const result = await running;
      expect(result.executionStatus).toBe('success');
      strayGroups.delete(pgid);
    });

    it('records a gate probe’s group like a Shell’s, so an SSH foreground stop reaches what it leaves behind', async () => {
      // The probe's script starts a child it does not wait for; on an SSH
      // Runtime the group is stopped at completion, as for a Shell call.
      await writeFile(
        path.join(workspace, 'probe.sh'),
        'sleep 30 >/dev/null 2>&1 &\nsleep 0.5\necho started\n',
      );
      const tools = createManagedToolSet(workspace, 'session-b');
      const exec = new ManagedToolExecutor(
        async () => tools,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { ledger, sshForegroundOnly: true, groupEvidenceTimeoutMs: 2_000 },
      );
      const input = { gate: 'sh ./probe.sh' };
      const running = exec.execute(
        reference('gate-1', input),
        'managed_automation_gate',
        input,
      );
      const pgid = await recordedGroup();
      strayGroups.add(pgid);
      const result = await running;
      expect(result.executionStatus).toBe('success');
      expect(JSON.stringify(result.responseParts)).toContain('started');
      expect(processGroupLiveness(pgid)).toBe('gone');
      await exec.close();
      strayGroups.delete(pgid);
    });

    it('settles a cancel only once the whole process group is gone', async () => {
      const exec = executor();
      const input = {
        command: LONG_RUN,
        description: 'long-running foreground process',
      };
      const ref = reference('call-2', input);
      const running = exec.execute(ref, 'run_shell_command', input);
      const pgid = await recordedGroup();
      strayGroups.add(pgid);

      exec.cancel(ref);
      const result = await running;
      expect(result.executionStatus).toBe('cancelled');
      // The settlement carried the evidence: no member of the group answers.
      expect(processGroupLiveness(pgid)).toBe('gone');
      await exec.close();
      strayGroups.delete(pgid);
    });

    it('makes the call unknown when the group outlives the evidence budget', async () => {
      // The exit-evidence answer is doubled: a real group that outlives the
      // escalation window needs a coordination the test host cannot always
      // provide, and what the executor must map is the outcome, not the
      // weather. The ledger double answers 'denied', as an unkillable group
      // would.
      const waitForGroupExit = vi.fn(async () => 'denied' as const);
      const doubled = {
        addGroup: ledger.addGroup.bind(ledger),
        outstandingGroups: ledger.outstandingGroups.bind(ledger),
        waitForGroupExit,
        killOutstanding: ledger.killOutstanding.bind(ledger),
        complete: ledger.complete.bind(ledger),
        prune: ledger.prune.bind(ledger),
        watch: ledger.watch.bind(ledger),
      } as unknown as ManagedRuntimeLedger;
      const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-b', {
        ledger: doubled,
        groupEvidenceTimeoutMs: 800,
      });
      const input = {
        command: LONG_RUN,
        description: 'long-running foreground process',
      };
      const ref = reference('call-3', input);
      const running = exec.execute(ref, 'run_shell_command', input);
      const pgid = await recordedGroup();
      strayGroups.add(pgid);

      exec.cancel(ref);
      await expect(running).rejects.toBeInstanceOf(ManagedMcpToolUnknownError);
      expect(exec.status(ref)).toMatchObject({ state: 'unknown' });
      // The call is not journaled settled anywhere: status reports unknown
      // and the ledger keeps naming the group.
      expect(waitForGroupExit).toHaveBeenCalledWith(pgid, 800);
      expect(ledger.outstandingGroups().map((group) => group.pgid)).toContain(
        pgid,
      );
      // The memory view is only as good as its file: the on-disk document
      // names the same group, proving the durable-first write carried it.
      const onDisk = ledgerTestInternals.readLedgerDocument(ledgerFile);
      expect(onDisk?.groups.map((group) => group.pgid)).toContain(pgid);
      await exec.close();
      strayGroups.delete(pgid);
    });

    it('kills in pid order when the ledger fails to record: never a settle-then-kill', async () => {
      // The failure path has one admissible order: the ledger record is
      // attempted and the kill is INITIATED before the caller hears the call
      // failed. The kill is deliberately not awaited — post-SIGKILL reaping
      // is scheduler-paced, so the group may still be running at the settle.
      const events: string[] = [];
      const realWait = ledger.waitForGroupExit.bind(ledger);
      let killed: number | undefined;
      const doubled = {
        addGroup: () => {
          events.push('record-fail');
          throw new Error('ledger disk full');
        },
        outstandingGroups: ledger.outstandingGroups.bind(ledger),
        waitForGroupExit: (pgid: number, budgetMs: number) => {
          events.push('kill-started');
          // The doubled addGroup keeps this group out of every ledger view,
          // so the afterEach net is the only reaper left if the test fails
          // before close().
          strayGroups.add(pgid);
          killed = pgid;
          return realWait(pgid, budgetMs);
        },
        killOutstanding: ledger.killOutstanding.bind(ledger),
        complete: ledger.complete.bind(ledger),
        prune: ledger.prune.bind(ledger),
        watch: ledger.watch.bind(ledger),
      } as unknown as ManagedRuntimeLedger;
      const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-b', {
        ledger: doubled,
        groupEvidenceTimeoutMs: 800,
      });
      const input = {
        command: LONG_RUN,
        description: 'long-running foreground process',
      };
      const result = await exec.execute(
        reference('call-order', input),
        'run_shell_command',
        input,
      );
      expect(events.slice(0, 2)).toEqual(['record-fail', 'kill-started']);
      expect(result.executionStatus).toBe('error');
      await exec.close();
      strayGroups.delete(killed!);
    });

    it('fails the call and kills the group when the ledger cannot record it', async () => {
      // A group that never reached the ledger must not outlive the failure:
      // the pid callback stops it first, then the call fails loudly.
      const realWait = ledger.waitForGroupExit.bind(ledger);
      const seen: number[] = [];
      const doubled = {
        addGroup: () => {
          throw new Error('ledger disk full');
        },
        outstandingGroups: ledger.outstandingGroups.bind(ledger),
        waitForGroupExit: (pgid: number, budgetMs: number) => {
          seen.push(pgid);
          return realWait(pgid, budgetMs);
        },
        killOutstanding: ledger.killOutstanding.bind(ledger),
        complete: ledger.complete.bind(ledger),
        prune: ledger.prune.bind(ledger),
        watch: ledger.watch.bind(ledger),
      } as unknown as ManagedRuntimeLedger;
      const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-b', {
        ledger: doubled,
        groupEvidenceTimeoutMs: 800,
      });
      const input = {
        command: LONG_RUN,
        description: 'long-running foreground process',
      };
      const result = await exec.execute(
        reference('call-3a', input),
        'run_shell_command',
        input,
      );
      expect(result.executionStatus).toBe('error');
      expect(result.error?.message).toContain('ledger disk full');
      expect(seen).toHaveLength(1);
      // The kill must be INITIATED before the caller hears the failure. The
      // ledger double never observes signalProcessGroup, so the oracle is
      // the group leader's kernel state after a synchronous spin: long
      // enough for a sent SIGKILL to land, and — a spin yields to the
      // kernel but never to the event loop — proof that a kill deferred to
      // a macrotask cannot have run. Linux-only: /proc is the readable
      // kernel state.
      if (process.platform === 'linux') {
        const spinUntil = Date.now() + 40;
        while (Date.now() < spinUntil) {
          // Busy on purpose: yielding would let a deferred kill land here.
        }
        let state: string | undefined;
        try {
          const stat = readFileSync(`/proc/${seen[0]!}/stat`, 'utf8');
          // `pid (comm) state …` — comm itself may hold spaces and parens,
          // so the state is the first field after the LAST ')'.
          state = stat
            .slice(stat.lastIndexOf(')') + 1)
            .trim()
            .split(' ')[0];
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          state = undefined; // Reaped already: not running by any measure.
        }
        expect(state ?? 'gone').not.toMatch(/^[RS]$/);
      }
      // The callback killed the group it could not record. Post-SIGKILL
      // reaping is scheduler-paced: assert the consequence it settles into,
      // never the instant the kill lands.
      const deathDeadline = Date.now() + 3_000;
      while (processGroupLiveness(seen[0]!) !== 'gone') {
        if (Date.now() > deathDeadline) {
          throw new Error('the unrecorded group never died');
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await exec.close();
    });

    it('maps a throwing group-exit proof to an unknown outcome', async () => {
      // The settle-evidence read is itself a filesystem move: its failure is
      // contained as 'denied', which makes the outcome unknown — never a
      // settled cancel over a group that may still run.
      const waitForGroupExit = vi.fn(async () => {
        throw new Error('ledger unreadable');
      });
      const doubled = {
        addGroup: ledger.addGroup.bind(ledger),
        outstandingGroups: ledger.outstandingGroups.bind(ledger),
        waitForGroupExit,
        killOutstanding: ledger.killOutstanding.bind(ledger),
        complete: ledger.complete.bind(ledger),
        prune: ledger.prune.bind(ledger),
        watch: ledger.watch.bind(ledger),
      } as unknown as ManagedRuntimeLedger;
      const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-b', {
        ledger: doubled,
        groupEvidenceTimeoutMs: 800,
      });
      const input = {
        command: LONG_RUN,
        description: 'long-running foreground process',
      };
      const ref = reference('call-3b', input);
      const running = exec.execute(ref, 'run_shell_command', input);
      const pgid = await recordedGroup();
      strayGroups.add(pgid);

      exec.cancel(ref);
      await expect(running).rejects.toBeInstanceOf(ManagedMcpToolUnknownError);
      expect(exec.status(ref)).toMatchObject({ state: 'unknown' });
      await exec.close();
      strayGroups.delete(pgid);
    });

    it('strict SSH retirement refuses a failed or incomplete ledger sweep', async () => {
      const exec = executor();
      const sweep = vi
        .spyOn(ledger, 'killOutstanding')
        .mockResolvedValue([
          { pgid: 42424242, callId: 'unproven', startedAt: 1 },
        ]);
      await expect(
        exec.retireSsh('550e8400-e29b-41d4-a716-446655440000'),
      ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
      expect(existsSync(ledgerFile)).toBe(true);
      sweep.mockRejectedValueOnce(new Error('disk failed'));
      await expect(
        exec.retireSsh('550e8400-e29b-41d4-a716-446655440000'),
      ).rejects.toThrow('disk failed');
      sweep.mockRestore();
      vi.spyOn(ledger, 'complete').mockReturnValueOnce(false);
      await expect(
        exec.retireSsh('550e8400-e29b-41d4-a716-446655440000'),
      ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
      await exec.close();
    });

    it('refuses SSH background and monitor requests before resolving any tools or capture', async () => {
      const toolsFor = vi.fn(async () => undefined);
      const prepare = vi.fn();
      const exec = new ManagedToolExecutor(
        toolsFor,
        { prepare },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { ledger, sshForegroundOnly: true },
      );
      for (const input of [
        { command: 'true', is_background: true },
        { command: 'true', is_monitor: true },
      ]) {
        await expect(
          exec.execute(
            reference('blocked-v2', input),
            'run_shell_command',
            input,
          ),
        ).rejects.toBeInstanceOf(ManagedToolConflictError);
      }
      for (const kind of [
        'background',
        'monitor',
        'capture-background',
        'native-monitor',
      ]) {
        const input = {
          command: 'true',
          ...(kind === 'background' ? { is_background: true } : {}),
          ...(kind === 'monitor' ? { is_monitor: true } : {}),
        };
        await expect(
          exec.executeV3({
            reference: reference(`blocked-${kind}`, input),
            capture: {
              ...csiAckFixture.response.captureIdentity,
              capturePolicy: 'complete_required',
              ...(kind === 'capture-background' ? { background: true } : {}),
            },
            toolName:
              kind === 'native-monitor' ? 'monitor' : 'run_shell_command',
            input,
          }),
        ).rejects.toBeInstanceOf(ManagedToolConflictError);
      }
      expect(toolsFor).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
      await exec.retireSsh('550e8400-e29b-41d4-a716-446655440000');
    });

    it.each([2, 3])(
      'stops only the SSH v%i foreground group before settling a leader that leaves children',
      async (version) => {
        const tools = createManagedToolSet(workspace, 'session-b');
        const identity = { ...csiAckFixture.response.captureIdentity };
        const manifest = { ...csiAckFixture.request.acknowledgement.manifest };
        const sink = {
          identity,
          write: async () => {},
          finish: async () => {},
          setStarted: () => {},
          setProcessResult: () => {},
          finalize: async (): Promise<ToolResultEnvelope> => ({
            executionStatus: 'success',
            responseParts: [],
            capture: {
              captureStatus: 'complete',
              captureReason: null,
              manifest,
              deliveryStatus: 'pending',
              previewTruncated: false,
            },
          }),
        } as unknown as ManagedShellCaptureSink;
        const exec = new ManagedToolExecutor(
          async () => tools,
          { prepare: async () => ({ identity, sink }) },
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { ledger, sshForegroundOnly: true, groupEvidenceTimeoutMs: 1_000 },
        );
        const slowInput = {
          command: LONG_RUN,
          description: 'independent running call',
        };
        const slowRef = reference('independent', slowInput);
        const slow = exec.execute(slowRef, 'run_shell_command', slowInput);
        const independent = await recordedGroup();
        strayGroups.add(independent);
        const pidFile = path.join(workspace, 'orphan.pid');
        const input = {
          command: `nohup sleep 35 </dev/null >/dev/null 2>&1 & echo $! > '${pidFile.replaceAll("'", "'\\''")}'; sleep 0.3`,
          description:
            'foreground leader with an inherited process group child',
        };
        try {
          const ref = reference('orphan', input);
          const result =
            version === 2
              ? await exec.execute(ref, 'run_shell_command', input)
              : await exec.executeV3({
                  reference: ref,
                  toolName: 'run_shell_command',
                  input,
                  capture: {
                    ...csiAckFixture.capture,
                    sessionId: ref.sessionId,
                    turnId: ref.promptId,
                  },
                });
          for (const group of ledger.outstandingGroups())
            strayGroups.add(group.pgid);
          expect(result).toMatchObject(
            version === 2
              ? { executionStatus: 'success' }
              : { state: 'settled', result: { executionStatus: 'success' } },
          );
          const childPid = Number(await readFile(pidFile, 'utf8'));
          expect(() => process.kill(childPid, 0)).toThrow();
          expect(processGroupLiveness(independent)).toBe('alive');
        } finally {
          exec.cancel(slowRef);
          await slow;
          await exec.close();
        }
      },
    );

    it('records a captured v3 Shell group and retires only after its committed ACK', async () => {
      const tools = createManagedToolSet(workspace, 'session-b');
      const identity = { ...csiAckFixture.response.captureIdentity };
      const manifest = { ...csiAckFixture.request.acknowledgement.manifest };
      const sink = {
        identity,
        write: async () => {},
        finish: async () => {},
        setStarted: () => {},
        setProcessResult: () => {},
        finalize: async (
          executionStatus: ToolResultEnvelope['executionStatus'],
          responseParts: readonly unknown[],
        ): Promise<ToolResultEnvelope> => ({
          executionStatus,
          responseParts,
          capture: {
            captureStatus: 'complete',
            captureReason: null,
            manifest,
            deliveryStatus: 'pending',
            previewTruncated: false,
          },
        }),
      } as unknown as ManagedShellCaptureSink;
      const exec = new ManagedToolExecutor(
        async () => tools,
        { prepare: async () => ({ identity, sink }) },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { ledger },
      );
      const input = {
        command: 'sleep 0.2',
        description: 'captured foreground command',
      };
      const ref = reference('ssh-v3', input);
      const capture = {
        ...csiAckFixture.capture,
        sessionId: ref.sessionId,
        turnId: ref.promptId,
      };
      const running = exec.executeV3({
        reference: ref,
        toolName: 'run_shell_command',
        input,
        capture,
      });
      const pgid = await recordedGroup();
      strayGroups.add(pgid);
      expect(
        ledgerTestInternals
          .readLedgerDocument(ledgerFile)
          ?.groups.some((group) => group.pgid === pgid),
      ).toBe(true);
      expect(await running).toMatchObject({
        state: 'settled',
        result: {
          executionStatus: 'success',
          responseParts: [
            {
              text: expect.stringMatching(/^Command: sleep 0\.2\nDirectory: /),
            },
          ],
        },
      });
      const retirementId = '550e8400-e29b-41d4-a716-446655440000';
      await expect(exec.retireSsh(retirementId)).rejects.toBeInstanceOf(
        ManagedToolUnavailableError,
      );
      exec.acknowledgeV3(ref, {
        executionCallId: capture.executionCallId,
        manifest,
        deliveryStatus: 'committed',
        historyRevision: 1,
      });
      await expect(exec.retireSsh(retirementId)).resolves.toBeUndefined();
      expect(existsSync(ledgerFile)).toBe(false);
      expect(processGroupLiveness(pgid)).toBe('gone');
      strayGroups.delete(pgid);
    });

    it('retires a drain-proof lane on its settled capture without a committed ACK', async () => {
      // The external worker holds no control-plane credential: the Broker is
      // its publication's producer and acknowledges the worker's sequences
      // out of band, so no ACK ever reaches this journal. stopDrained calls
      // retireSsh only after every stream's EOF is acknowledged, so requiring
      // a committed ACK here would refuse every external close. Removing the
      // retiresOnDrainProof check in retireSsh turns this red.
      const tools = createManagedToolSet(workspace, 'session-b');
      const identity = { ...csiAckFixture.response.captureIdentity };
      const manifest = { ...csiAckFixture.request.acknowledgement.manifest };
      const sink = {
        identity,
        write: async () => {},
        finish: async () => {},
        setStarted: () => {},
        setProcessResult: () => {},
        finalize: async (): Promise<ToolResultEnvelope> => ({
          executionStatus: 'success',
          responseParts: [],
          capture: {
            captureStatus: 'complete',
            captureReason: null,
            manifest,
            deliveryStatus: 'pending',
            previewTruncated: false,
          },
        }),
      } as unknown as ManagedShellCaptureSink;
      const exec = new ManagedToolExecutor(
        async () => tools,
        {
          retiresOnDrainProof: true,
          prepare: async () => ({ identity, sink }),
        },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { ledger },
      );
      const input = {
        command: 'sleep 0.2',
        description: 'captured foreground command',
      };
      const ref = reference('ssh-drain-proof', input);
      const capture = {
        ...csiAckFixture.capture,
        sessionId: ref.sessionId,
        turnId: ref.promptId,
      };
      const running = exec.executeV3({
        reference: ref,
        toolName: 'run_shell_command',
        input,
        capture,
      });
      const pgid = await recordedGroup();
      strayGroups.add(pgid);
      expect((await running).state).toBe('settled');
      await expect(
        exec.retireSsh('550e8400-e29b-41d4-a716-446655440000'),
      ).resolves.toBeUndefined();
      expect(processGroupLiveness(pgid)).toBe('gone');
      strayGroups.delete(pgid);
    });

    it.each(['denied', 'throw', 'integrity'] as const)(
      'keeps SSH Shell outcome unknown when its group proof fails: %s',
      async (failure) => {
        const tools = createManagedToolSet(workspace, 'session-b');
        const exec = new ManagedToolExecutor(
          async () => tools,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { ledger, sshForegroundOnly: true },
        );
        const stop = vi.spyOn(ledger, 'stopGroup');
        if (failure === 'throw')
          stop.mockRejectedValue(new Error('group proof failed'));
        else stop.mockResolvedValue(failure === 'denied' ? 'denied' : 'gone');
        const integrity =
          failure === 'integrity'
            ? vi
                .spyOn(ledger, 'hasIntegrityFailure', 'get')
                .mockReturnValue(true)
            : undefined;
        const input = {
          command: 'true',
          description: 'uncertain foreground cleanup',
        };
        const ref = reference('unproven-ssh', input);
        try {
          await expect(
            exec.execute(ref, 'run_shell_command', input),
          ).rejects.toBeInstanceOf(ManagedMcpToolUnknownError);
          expect(exec.status(ref)).toMatchObject({ state: 'unknown' });
          expect(() => exec.acknowledge(ref)).toThrow('has not settled');
          await expect(
            exec.retireSsh('550e8400-e29b-41d4-a716-446655440000'),
          ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
        } finally {
          stop.mockRestore();
          integrity?.mockRestore();
          await exec.close();
        }
      },
    );

    it('never turns a failed Shell ledger write into a later clean proof', async () => {
      const exec = executor();
      const write = vi.spyOn(ledger, 'addGroup').mockImplementation(() => {
        throw new Error('ledger write failed');
      });
      const input = {
        command: 'sleep 0.2',
        description: 'fail ledger registration',
      };
      const ref = reference('bad-ledger', input);
      await exec.execute(ref, 'run_shell_command', input);
      write.mockRestore();
      exec.acknowledge(ref);
      await expect(
        exec.retireSsh('550e8400-e29b-41d4-a716-446655440000'),
      ).rejects.toThrow('ledger integrity');
      await exec.close();
    });

    it('close() leaves an unproven survivor named in the ledger on disk', async () => {
      // A group that could not be proven stopped keeps the ledger truth for
      // the host's sweeps; close() itself still completes.
      const survivor = { pgid: 42424242, callId: 'c-x', startedAt: 1 };
      const complete = vi.fn(() => true);
      const doubled = {
        addGroup: ledger.addGroup.bind(ledger),
        outstandingGroups: ledger.outstandingGroups.bind(ledger),
        waitForGroupExit: ledger.waitForGroupExit.bind(ledger),
        killOutstanding: vi.fn(async () => [survivor]),
        complete,
        prune: ledger.prune.bind(ledger),
        watch: ledger.watch.bind(ledger),
      } as unknown as ManagedRuntimeLedger;
      const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-b', {
        ledger: doubled,
      });
      await expect(exec.close()).resolves.toBeUndefined();
      expect(complete).not.toHaveBeenCalled();
      expect(existsSync(ledgerFile)).toBe(true);
    });

    it('close() contains a failing ledger sweep instead of rejecting', async () => {
      // A bookkeeping filesystem failure at close keeps the ledger and never
      // turns into a shutdown rejection.
      const doubled = {
        addGroup: ledger.addGroup.bind(ledger),
        outstandingGroups: ledger.outstandingGroups.bind(ledger),
        waitForGroupExit: ledger.waitForGroupExit.bind(ledger),
        killOutstanding: vi.fn(async () => {
          throw new Error('ledger directory vanished');
        }),
        complete: ledger.complete.bind(ledger),
        prune: ledger.prune.bind(ledger),
        watch: ledger.watch.bind(ledger),
      } as unknown as ManagedRuntimeLedger;
      const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-b', {
        ledger: doubled,
      });
      await expect(exec.close()).resolves.toBeUndefined();
      expect(existsSync(ledgerFile)).toBe(true);
    });

    it('close() kills what is still running and removes a proven ledger', async () => {
      const exec = executor();
      const input = {
        command: LONG_RUN,
        description: 'long-running foreground process',
      };
      const running = exec.execute(
        reference('call-4', input),
        'run_shell_command',
        input,
      );
      void running.catch(() => undefined);
      const pgid = await recordedGroup();
      strayGroups.add(pgid);

      await exec.close();
      expect(processGroupLiveness(pgid)).toBe('gone');
      expect(existsSync(ledgerFile)).toBe(false);
      strayGroups.delete(pgid);
    });

    it('leaves a Write outside the ledger and settles without evidence', async () => {
      const exec = executor();
      const input = {
        file_path: path.join(workspace, 'a.txt'),
        content: 'hello',
      };
      const result = await exec.execute(
        reference('call-5', input),
        'write_file',
        input,
      );
      expect(result.executionStatus).toBe('success');
      expect(ledger.outstandingGroups()).toEqual([]);
      await exec.close();
      expect(existsSync(ledgerFile)).toBe(false);
    });

    it('settles a cancel without evidence when no ledger is present', async () => {
      // A worker never given a ledger keeps the M5a behavior: the cancel is
      // the invocation's word, with no group bookkeeping anywhere.
      const bare = ManagedToolExecutor.forWorkspace(workspace, 'session-b');
      const input = {
        command: `"${process.execPath}" -e 'process.on("SIGTERM",()=>{});setInterval(()=>{},100)' & echo $!; wait`,
        description: 'group with a SIGTERM-ignoring member',
      };
      const ref = reference('call-6', input);
      const running = bare.execute(ref, 'run_shell_command', input);
      const deadline = Date.now() + 5_000;
      while (bare.status(ref)?.state !== 'executing') {
        if (Date.now() > deadline) throw new Error('call never started');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      bare.cancel(ref);
      const result = await running;
      expect(result.executionStatus).toBe('cancelled');
      // The member it printed kept running past the leader's exit: the M5a
      // witness, cleaned up here by bare hands.
      const printed = JSON.stringify(result.responseParts);
      const member = Number(/\b(\d{2,6})\b/u.exec(printed)?.[1]);
      if (Number.isSafeInteger(member) && member > 1) {
        try {
          process.kill(member, 'SIGKILL');
        } catch {
          // gone already
        }
      }
      // Fallback: the runaway member advertises its -e body in ps.
      for (const row of queryProcessTable().values()) {
        if (row.args.includes('setInterval(()=>{},100)')) {
          try {
            process.kill(row.pid, 'SIGKILL');
          } catch {
            // gone already
          }
        }
      }
      await bare.close();
    });
  },
);
import { MANAGED_WORKSPACE_CONTEXT_FILE_CHARS } from './managed-runtime-provider-protocol.js';

/** A FIFO is the only non-regular file that blocks a read instead of failing. */
const hasMkfifo = (() => {
  try {
    execFileSync('mkfifo', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

async function flush() {
  for (let index = 0; index < 10; index++) await Promise.resolve();
}

const input = { command: 'fixture' };
const reference = {
  sessionId: 'runtime-session-a',
  promptId: 'turn-a',
  callId: 'call-a',
  argsDigest: managedToolDigest(input),
};

describe('confined Shell executor', () => {
  const success = {
    executionStatus: 'success' as const,
    responseParts: [{ type: 'text' as const, text: 'original' }],
  };

  function executor(
    gate = Promise.resolve(),
    confinedShell = vi.fn(
      async (): Promise<ManagedToolResultPayload | undefined> => success,
    ),
  ) {
    return new ManagedToolExecutor(
      async ({ sessionId }) => {
        await gate;
        return {
          sessionId,
          directory: '/workspace',
          tools: new Map(),
          admitsDirectory: () => true,
        };
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { confinedShell },
    );
  }

  it('keeps the original result when a changed replay is refused', async () => {
    const launch = vi.fn(async () => success);
    const runtime = executor(undefined, launch);
    const shell = 'run_shell_command';
    expect(await runtime.execute(reference, shell, input)).toEqual(success);
    await expect(
      runtime.execute(reference, shell, { ...input, is_background: true }),
    ).rejects.toBeInstanceOf(ManagedToolConflictError);
    expect(await runtime.execute(reference, shell, input)).toEqual(success);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('fences only the Session whose pending start could still launch', async () => {
    const gate = deferred();
    const launch = vi.fn(async () => success);
    const runtime = executor(gate.promise, launch);
    const pending = runtime.execute(reference, 'run_shell_command', input);

    expect(runtime.closeConfinedSessionAdmission('other-session')).toBe(true);
    expect(runtime.closeConfinedSessionAdmission(reference.sessionId)).toBe(
      false,
    );
    expect(runtime.isSessionAdmissionClosed(reference.sessionId)).toBe(true);
    gate.resolve();
    await expect(pending).rejects.toBeInstanceOf(ManagedToolConflictError);
    expect(runtime.closeConfinedSessionAdmission(reference.sessionId)).toBe(
      true,
    );
    expect(launch).not.toHaveBeenCalled();
  });

  it('allows handback after a proven pre-execution failure', async () => {
    const result = {
      executionStatus: 'not_started' as const,
      responseParts: [],
    };
    const runtime = executor(
      undefined,
      vi.fn(async () => result),
    );

    await expect(
      runtime.execute(reference, 'run_shell_command', input),
    ).resolves.toEqual(result);
    expect(runtime.closeConfinedSessionAdmission(reference.sessionId)).toBe(
      true,
    );
  });

  it('blocks handback while launch completion is unknown', async () => {
    const runtime = executor(
      undefined,
      vi.fn(async () => undefined),
    );

    await expect(
      runtime.execute(reference, 'run_shell_command', input),
    ).rejects.toBeInstanceOf(ManagedMcpToolUnknownError);
    expect(runtime.closeConfinedSessionAdmission(reference.sessionId)).toBe(
      false,
    );
  });

  it('allows handback after verified cancellation settles the original call', async () => {
    const started = deferred();
    const stopped = deferred();
    const cancelled = {
      executionStatus: 'cancelled' as const,
      responseParts: [],
    };
    const runtime = executor(
      undefined,
      vi.fn(async () => {
        started.resolve();
        await stopped.promise;
        return cancelled;
      }),
    );
    const run = runtime.execute(reference, 'run_shell_command', input);
    await started.promise;
    expect(runtime.cancel(reference)).toMatchObject({
      state: 'cancel_requested',
    });
    expect(runtime.closeConfinedSessionAdmission(reference.sessionId)).toBe(
      false,
    );
    stopped.resolve();
    await expect(run).resolves.toEqual(cancelled);
    expect(runtime.acknowledge(reference)).toMatchObject({
      state: 'acknowledged',
    });
    expect(runtime.closeConfinedSessionAdmission(reference.sessionId)).toBe(
      true,
    );
  });
});

const capture = {
  tenantId: 'tenant-a',
  sessionId: 'session-a',
  turnId: 'turn-a',
  executionCallId: 'execution-a',
  bindingGeneration: '1',
  capturePolicy: 'complete_required' as const,
};
const retirementId = '550e8400-e29b-41d4-a716-446655440000';

afterEach(() => vi.restoreAllMocks());

describe('Managed Tool worker admission seal', () => {
  it('seals the same Hook runtime and keeps its lifecycle blocker after close', async () => {
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: 'session',
    };
    const pin = {
      catalogId: 'hooks',
      catalogRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    const hooks = new ManagedHookRuntime(
      { ...sessionKey, workspaceGeneration: '1' },
      async () => '/fixture',
      {
        version: 1,
        catalogs: [
          {
            ...pin,
            tenantId: sessionKey.tenantId,
            workspaceId: sessionKey.workspaceId,
            hooks: [],
          },
        ],
      },
    );
    const executor = new ManagedToolExecutor(
      async () => undefined,
      undefined,
      undefined,
      hooks,
    );
    const catalog = {
      kind: 'hook-catalog',
      sessionKey,
      operationId: 'catalog',
      pin,
    };
    await hooks.control('runtime-session', catalog);
    const seal = vi.spyOn(hooks, 'sealAdmission');
    executor.sealAdmission(retirementId);
    expect(seal).toHaveBeenCalledOnce();
    expect(executor.getDrainObservation(retirementId)).toMatchObject({
      workState: 'BLOCKED',
      blockers: ['hook_lifecycle_unqualified'],
      pendingStarts: 0,
      pendingInvocations: 0,
    });
    await expect(
      hooks.control('runtime-session', { ...catalog, operationId: 'new' }),
    ).rejects.toThrow('managed_hook_closed');
    await executor.close();
    expect(executor.getDrainObservation(retirementId).blockers).toContain(
      'hook_lifecycle_unqualified',
    );
  });

  it('pins a canonical retirement UUID and never reports durable completion', () => {
    const executor = new ManagedToolExecutor(async () => undefined);
    expect(() => executor.getDrainObservation(retirementId)).toThrow(
      ManagedToolConflictError,
    );
    for (const invalid of ['', retirementId.toUpperCase(), 'retirement-a'])
      expect(() => executor.sealAdmission(invalid)).toThrow(
        ManagedToolInvalidError,
      );
    expect(executor.isAdmissionOpen).toBe(true);
    executor.sealAdmission(retirementId);
    executor.sealAdmission(retirementId);
    expect(executor.isAdmissionOpen).toBe(false);
    expect(() =>
      executor.sealAdmission('550e8400-e29b-41d4-a716-446655440001'),
    ).toThrow(ManagedToolConflictError);
    expect(() =>
      executor.getDrainObservation('550e8400-e29b-41d4-a716-446655440001'),
    ).toThrow(ManagedToolConflictError);
    expect(executor.getDrainObservation(retirementId)).toEqual({
      state: 'DRAINING',
      workState: 'QUIESCENT',
      pendingStarts: 0,
      pendingInvocations: 0,
      blockers: [],
    });
  });

  it.each(['v2-lookup', 'v3-lookup', 'v3-capture'] as const)(
    'refuses a parked %s after seal with zero invocation starts',
    async (point) => {
      const entered = deferred();
      const gate = deferred();
      const build = vi.fn();
      const tools: ManagedToolSet = {
        sessionId: reference.sessionId,
        admitsDirectory: () => true,
        tools: new Map([
          [
            'run_shell_command',
            {
              validateToolParams: () => null,
              build,
            } as unknown as AnyDeclarativeTool,
          ],
        ]),
      };
      const prepare = vi.fn(async () => {
        if (point === 'v3-capture') {
          entered.resolve();
          await gate.promise;
        }
        return { identity: {}, sink: {} } as Awaited<
          ReturnType<ManagedShellCapturePublisher['prepare']>
        >;
      });
      const executor = new ManagedToolExecutor(
        async () => {
          if (point !== 'v3-capture') {
            entered.resolve();
            await gate.promise;
          }
          return tools;
        },
        { prepare },
      );
      const request =
        point === 'v2-lookup'
          ? executor.execute(reference, 'run_shell_command', input)
          : executor.executeV3({
              reference,
              capture,
              toolName: 'run_shell_command',
              input,
            });
      const refused = request.catch((error: unknown) => error);
      await entered.promise;
      executor.sealAdmission(retirementId);
      expect(executor.getDrainObservation(retirementId).workState).toBe(
        point === 'v3-capture' ? 'BLOCKED' : 'PENDING',
      );
      gate.resolve();
      expect(await refused).toBeInstanceOf(ManagedToolUnavailableError);
      await flush();
      expect(build).not.toHaveBeenCalled();
      expect(executor.getDrainObservation(retirementId).pendingStarts).toBe(0);
      if (point === 'v3-capture')
        expect(executor.getDrainObservation(retirementId).blockers).toContain(
          'capture_preparation_unqualified',
        );
      expect(executor.statusV3(reference).state).toBe('unknown');
    },
  );

  it('observes the actual original result, preserving replay and cancellation', async () => {
    const entered = deferred();
    const gate = deferred();
    const execute = vi.fn(async () => {
      entered.resolve();
      await gate.promise;
      return { llmContent: 'original bytes', returnDisplay: 'original bytes' };
    });
    const resolver = vi.fn(async () => ({
      sessionId: reference.sessionId,
      admitsDirectory: () => true,
      tools: new Map([
        [
          'read_file',
          { build: () => ({ execute }) } as unknown as AnyDeclarativeTool,
        ],
      ]),
    }));
    const executor = new ManagedToolExecutor(resolver);
    const request = executor.execute(reference, 'read_file', {});
    await entered.promise;
    executor.sealAdmission(retirementId);
    const replay = executor.execute(reference, 'read_file', {});
    expect(executor.cancel(reference)?.state).toBe('cancel_requested');
    expect(executor.getDrainObservation(retirementId).workState).toBe(
      'PENDING',
    );
    await expect(
      executor.execute({ ...reference, callId: 'fresh' }, 'read_file', {}),
    ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
    gate.resolve();
    const result = await request;
    expect(await replay).toEqual(result);
    await flush();
    expect(result.responseParts).toEqual([
      { type: 'text', text: 'original bytes' },
    ]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(executor.getDrainObservation(retirementId).workState).toBe(
      'QUIESCENT',
    );
  });

  it('reads and writes real text before observing quiescence', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'qwen-worker-seal-'),
    );
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(directory, 'global'),
    );
    const executor = ManagedToolExecutor.forWorkspace(
      directory,
      reference.sessionId,
    );
    try {
      const file_path = path.join(directory, 'actual.txt');
      expect(
        (
          await executor.execute(reference, 'write_file', {
            file_path,
            content: 'actual bytes\n',
          })
        ).executionStatus,
      ).toBe('success');
      const read = await executor.execute(
        { ...reference, callId: 'read' },
        'read_file',
        { file_path },
      );
      expect(read.executionStatus).toBe('success');
      expect(JSON.stringify(read.responseParts)).toContain('actual bytes');
      expect(await readFile(file_path, 'utf8')).toBe('actual bytes\n');
      await flush();
      executor.sealAdmission(retirementId);
      expect(executor.getDrainObservation(retirementId).workState).toBe(
        'QUIESCENT',
      );
      expect(
        (
          await executor.execute(reference, 'write_file', {
            file_path,
            content: 'actual bytes\n',
          })
        ).executionStatus,
      ).toBe('success');
      await expect(
        executor.execute(
          { ...reference, callId: 'fresh-write' },
          'write_file',
          { file_path, content: 'bad' },
        ),
      ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
      expect(await readFile(file_path, 'utf8')).toBe('actual bytes\n');
    } finally {
      await executor.close();
      unregisterSessionModel(reference.sessionId);
      unregisterSessionProjectDir(reference.sessionId);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    'unknown',
    'partial',
    'uncommitted',
    'blocked',
    'committed',
  ] as const)(
    'retains %s capture blockers despite a fulfilled invocation',
    async (outcome) => {
      const finalize = vi.fn(async () => {
        if (outcome === 'unknown') throw new Error('publication failed');
        return {
          executionStatus: 'success',
          responseParts: [],
          capture: {
            captureStatus: outcome === 'partial' ? 'partial' : 'complete',
            deliveryStatus: outcome === 'blocked' ? 'blocked' : 'pending',
            manifest: {
              resourceId: 'manifest-a',
              kind: 'managed-tool-result-manifest',
              schemaVersion: 1,
              byteLength: 1,
              digest: `sha256:${'a'.repeat(64)}`,
            },
            previewTruncated: false,
          },
        };
      });
      const tools: ManagedToolSet = {
        sessionId: reference.sessionId,
        admitsDirectory: () => true,
        tools: new Map([
          [
            'run_shell_command',
            {
              validateToolParams: () => null,
              build: () => ({
                execute: async () => ({
                  llmContent: 'result',
                  returnDisplay: 'result',
                }),
              }),
            } as unknown as AnyDeclarativeTool,
          ],
        ]),
      };
      const executor = new ManagedToolExecutor(async () => tools, {
        prepare: async () =>
          ({ identity: {}, sink: { finalize } }) as unknown as Awaited<
            ReturnType<ManagedShellCapturePublisher['prepare']>
          >,
      });
      const request = {
        reference,
        capture,
        toolName: 'run_shell_command',
        input,
      };
      const original = await executor.executeV3(request);
      await flush();
      executor.sealAdmission(retirementId);
      expect(await executor.executeV3(request)).toEqual(original);
      if (outcome === 'committed') {
        expect(
          executor.acknowledgeV3(reference, {
            executionCallId: capture.executionCallId,
            manifest: original.result!.capture!.manifest,
            deliveryStatus: 'committed',
            historyRevision: 7,
          }).result?.capture?.deliveryStatus,
        ).toBe('committed');
      }
      const observed = executor.getDrainObservation(retirementId);
      expect(observed.workState).toBe('BLOCKED');
      expect(observed.blockers).toContain('shell_lifecycle_unqualified');
      if (outcome === 'unknown')
        expect(observed.blockers).toContain('execution_outcome_unknown');
      else if (outcome !== 'committed')
        expect(observed.blockers).toContain('capture_uncommitted');
      else expect(observed.blockers).not.toContain('capture_uncommitted');
      if (outcome === 'partial')
        expect(observed.blockers).toContain('capture_incomplete');
      await executor.close();
      expect(executor.getDrainObservation(retirementId).blockers).toContain(
        'shutdown_started',
      );
      expect(executor.getDrainObservation(retirementId).workState).toBe(
        'BLOCKED',
      );
    },
  );

  it('keeps completed ordinary Shell activity blocked after close', async () => {
    const executor = new ManagedToolExecutor(async () => ({
      sessionId: reference.sessionId,
      admitsDirectory: () => true,
      tools: new Map([
        [
          'run_shell_command',
          {
            validateToolParams: () => null,
            build: () => ({
              execute: async () => ({
                llmContent: 'shell result',
                returnDisplay: 'shell result',
              }),
            }),
          } as unknown as AnyDeclarativeTool,
        ],
      ]),
    }));
    await executor.execute(reference, 'run_shell_command', input);
    executor.sealAdmission(retirementId);
    expect(executor.getDrainObservation(retirementId).blockers).toContain(
      'shell_lifecycle_unqualified',
    );
    await executor.close();
    expect(executor.getDrainObservation(retirementId).blockers).toEqual([
      'shell_lifecycle_unqualified',
      'shutdown_started',
    ]);
  });

  it('keeps a provider claim blocked after unclaim and refuses a fresh claim', () => {
    const executor = new ManagedToolExecutor(async () => undefined);
    executor.claimProviderSession('provider-a');
    executor.unclaimProviderSession('provider-a');
    executor.sealAdmission(retirementId);
    expect(executor.getDrainObservation(retirementId).blockers).toContain(
      'provider_lifecycle_unqualified',
    );
    expect(() => executor.claimProviderSession('provider-b')).toThrow(
      ManagedToolConflictError,
    );
  });

  it('uses the composer history for mutation, retains retry results and refuses external changes', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'qwen-composer-history-'),
    );
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(directory, 'global'),
    );
    const file = path.join(directory, 'note.txt');
    await writeFile(file, 'before');
    const history = new ManagedRuntimeFileHistory(
      reference.sessionId,
      directory,
      null,
    );
    await history.ready();
    await history.prepare(reference.promptId, ['note.txt']);
    const invoke = vi.fn(async () => {
      await writeFile(file, 'after');
      return { llmContent: 'written', returnDisplay: 'written' };
    });
    const executor = new ManagedToolExecutor(async () => ({
      sessionId: reference.sessionId,
      directory,
      fileHistory: history,
      admitsDirectory: () => true,
      tools: new Map([
        [
          'write_file',
          {
            build: () => ({ execute: invoke }),
          } as unknown as AnyDeclarativeTool,
        ],
      ]),
    }));
    try {
      const result = await executor.execute(reference, 'write_file', {
        file_path: file,
      });
      expect(result.executionStatus).toBe('success');
      expect(await readFile(file, 'utf8')).toBe('after');
      expect(history.state().snapshots).toHaveLength(1);
      expect(history.state().files['note.txt']?.digest).toBe(
        `sha256:${createHash('sha256').update('after').digest('hex')}`,
      );
      expect(
        await executor.execute(reference, 'write_file', { file_path: file }),
      ).toEqual(result);
      expect(invoke).toHaveBeenCalledTimes(1);
      await writeFile(file, 'outside change');
      const refused = await executor.execute(
        { ...reference, callId: 'later-call' },
        'write_file',
        { file_path: file },
      );
      expect(refused.executionStatus).toBe('error');
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(await readFile(file, 'utf8')).toBe('outside change');
    } finally {
      await executor.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('confines retained file inputs without observing ambient pathnames', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'qwen-retained-path-'),
    );
    const invoke = vi.fn(async () => ({
      llmContent: 'owned read',
      returnDisplay: 'owned read',
    }));
    const executor = new ManagedToolExecutor(async () => ({
      sessionId: reference.sessionId,
      directory,
      workspaceRoot: path.dirname(directory),
      retainedFileHistory: {} as NonNullable<
        ManagedToolSet['retainedFileHistory']
      >,
      admitsDirectory: () => true,
      tools: new Map([
        [
          'read_file',
          {
            build: () => ({ execute: invoke }),
          } as unknown as AnyDeclarativeTool,
        ],
      ]),
    }));
    const metadata = [
      vi.spyOn(fs.promises, 'realpath'),
      vi.spyOn(fs.promises, 'lstat'),
      vi.spyOn(fs.promises, 'readlink'),
    ];
    syncBuiltinESMExports();
    try {
      expect(
        (
          await executor.execute(reference, 'read_file', {
            file_path: 'note.txt',
          })
        ).executionStatus,
      ).toBe('success');
      expect(
        (
          await executor.execute(
            { ...reference, callId: 'escaped-read' },
            'read_file',
            { file_path: '../escaped.txt' },
          )
        ).executionStatus,
      ).toBe('error');
      expect(invoke).toHaveBeenCalledTimes(1);
      for (const observation of metadata)
        expect(observation).not.toHaveBeenCalled();
    } finally {
      await executor.close();
      for (const observation of metadata) observation.mockRestore();
      syncBuiltinESMExports();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['missing', 'foreign'] as const)(
    'refuses a %s retained composer history before mutation',
    async (fault) => {
      const directory = await mkdtemp(
        path.join(os.tmpdir(), 'qwen-composer-history-refusal-'),
      );
      const invoke = vi.fn();
      const executor = new ManagedToolExecutor(async () => ({
        sessionId: reference.sessionId,
        directory,
        retainedFileHistory: {} as NonNullable<
          ManagedToolSet['retainedFileHistory']
        >,
        fileHistory:
          fault === 'foreign'
            ? new ManagedRuntimeFileHistory('foreign-owner', directory, null)
            : undefined,
        admitsDirectory: () => true,
        tools: new Map([
          [
            'write_file',
            {
              build: () => ({ execute: invoke }),
            } as unknown as AnyDeclarativeTool,
          ],
        ]),
      }));
      try {
        expect(
          (
            await executor.execute(reference, 'write_file', {
              file_path: path.join(directory, 'note.txt'),
            })
          ).executionStatus,
        ).toBe('error');
        expect(invoke).not.toHaveBeenCalled();
        expect(existsSync(path.join(directory, 'note.txt'))).toBe(false);
      } finally {
        await executor.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('keeps original history snapshots without resolving a new Workspace', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'qwen-worker-history-seal-'),
    );
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(directory, 'global'),
    );
    const resolver = vi.fn(async () => ({
      sessionId: reference.sessionId,
      directory,
      admitsDirectory: () => true,
      tools: new Map(),
    }));
    const executor = new ManagedToolExecutor(resolver);
    try {
      const original = await executor.controlFileHistory(
        'owner-a',
        reference.sessionId,
        { kind: 'raw-file-history', action: 'bind', state: null },
      );
      executor.sealAdmission(retirementId);
      executor.closeSessionAdmission(reference.sessionId);
      expect(
        await executor.controlFileHistory('owner-a', reference.sessionId, {
          kind: 'raw-file-history',
          action: 'snapshot',
        }),
      ).toEqual(original);
      expect(resolver).toHaveBeenCalledTimes(1);
      await expect(
        executor.controlFileHistory('wrong-owner', reference.sessionId, {
          kind: 'raw-file-history',
          action: 'snapshot',
        }),
      ).rejects.toBeInstanceOf(ManagedToolConflictError);
      await expect(
        executor.controlFileHistory('owner-a', reference.sessionId, {
          kind: 'raw-file-history',
          action: 'prepare',
          promptId: 'turn-a',
          paths: [],
        }),
      ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
      await executor.close();
      expect(
        await executor.controlFileHistory('owner-a', reference.sessionId, {
          kind: 'raw-file-history',
          action: 'snapshot',
        }),
      ).toEqual(original);
      expect(executor.getDrainObservation(retirementId).blockers).toContain(
        'shutdown_started',
      );
    } finally {
      await executor.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses retained history binding without the original composed history', async () => {
    const createBackup = vi.fn();
    const executor = new ManagedToolExecutor(async () => ({
      sessionId: reference.sessionId,
      directory: '/unadmitted-retained-workspace',
      admitsDirectory: () => true,
      tools: new Map(),
      retainedFileHistory: {
        withWorkingFile: vi.fn(),
        withBackupFile: vi.fn(),
        createBackup,
      },
    }));
    try {
      await expect(
        executor.controlFileHistory(reference.sessionId, reference.sessionId, {
          kind: 'raw-file-history',
          action: 'bind',
          state: null,
        }),
      ).rejects.toBeInstanceOf(ManagedToolConflictError);
      expect(createBackup).not.toHaveBeenCalled();
    } finally {
      await executor.close();
    }
  });

  it('refuses a queued original file invocation at its actual start boundary', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'qwen-worker-queued-seal-'),
    );
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(directory, 'global'),
    );
    const entered = deferred();
    const gate = deferred();
    const execute = vi.fn(async () => ({
      llmContent: 'unexpected',
      returnDisplay: 'unexpected',
    }));
    const executor = new ManagedToolExecutor(async () => ({
      sessionId: reference.sessionId,
      directory,
      admitsDirectory: () => true,
      tools: new Map([
        [
          'write_file',
          { build: () => ({ execute }) } as unknown as AnyDeclarativeTool,
        ],
      ]),
    }));
    try {
      await executor.controlFileHistory('owner-a', reference.sessionId, {
        kind: 'raw-file-history',
        action: 'bind',
        state: null,
      });
      vi.spyOn(
        ManagedRuntimeFileHistory.prototype,
        'execute',
      ).mockImplementation(async (_file, action) => {
        entered.resolve();
        await gate.promise;
        return action();
      });
      const request = executor.execute(reference, 'write_file', {
        file_path: path.join(directory, 'output.txt'),
      });
      await entered.promise;
      executor.sealAdmission(retirementId);
      expect(executor.getDrainObservation(retirementId).workState).toBe(
        'PENDING',
      );
      gate.resolve();
      expect((await request).executionStatus).toBe('not_started');
      expect(execute).not.toHaveBeenCalled();
      expect(executor.status(reference)?.state).toBe('settled');
      await flush();
      expect(executor.getDrainObservation(retirementId).workState).toBe(
        'QUIESCENT',
      );
    } finally {
      gate.resolve();
      await executor.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['prepare-throws', 'rewind-throws', 'rewind-failed-files'] as const)(
    'retains %s history uncertainty after its pending request ends',
    async (failure) => {
      const directory = await mkdtemp(
        path.join(os.tmpdir(), 'qwen-worker-history-failure-'),
      );
      vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
        path.join(directory, 'global'),
      );
      const executor = new ManagedToolExecutor(async () => ({
        sessionId: reference.sessionId,
        directory,
        admitsDirectory: () => true,
        tools: new Map(),
      }));
      const marker = path.join(directory, 'partial-effect.txt');
      try {
        const original = await executor.controlFileHistory(
          'owner-a',
          reference.sessionId,
          { kind: 'raw-file-history', action: 'bind', state: null },
        );
        const mutate = async () => {
          await writeFile(marker, 'original mutation began');
          throw new Error('post-mutation history failure');
        };
        if (failure === 'prepare-throws')
          vi.spyOn(
            ManagedRuntimeFileHistory.prototype,
            'prepare',
          ).mockImplementation(mutate);
        else if (failure === 'rewind-throws')
          vi.spyOn(
            ManagedRuntimeFileHistory.prototype,
            'rewind',
          ).mockImplementation(mutate);
        else
          vi.spyOn(
            ManagedRuntimeFileHistory.prototype,
            'rewind',
          ).mockImplementation(async function (
            this: ManagedRuntimeFileHistory,
          ) {
            await writeFile(marker, 'original mutation began');
            return {
              state: this.state(),
              filesChanged: [],
              filesFailed: ['partial-effect.txt'],
              conflict: false,
            };
          });
        const request = executor.controlFileHistory(
          'owner-a',
          reference.sessionId,
          failure === 'prepare-throws'
            ? {
                kind: 'raw-file-history',
                action: 'prepare',
                promptId: 'turn-a',
                paths: [],
              }
            : {
                kind: 'raw-file-history',
                action: 'rewind',
                promptId: 'turn-a',
              },
        );
        if (failure === 'rewind-failed-files')
          expect(await request).toMatchObject({
            filesFailed: ['partial-effect.txt'],
          });
        else
          await expect(request).rejects.toThrow(
            'post-mutation history failure',
          );
        expect(await readFile(marker, 'utf8')).toBe('original mutation began');
        await flush();
        executor.sealAdmission(retirementId);
        expect(executor.getDrainObservation(retirementId)).toMatchObject({
          workState: 'BLOCKED',
          pendingStarts: 0,
          blockers: ['history_control_outcome_unknown'],
        });
        expect(
          await executor.controlFileHistory('owner-a', reference.sessionId, {
            kind: 'raw-file-history',
            action: 'snapshot',
          }),
        ).toEqual(original);
        executor.closeSessionAdmission(reference.sessionId);
        await executor.close();
        expect(executor.getDrainObservation(retirementId).blockers).toContain(
          'history_control_outcome_unknown',
        );
      } finally {
        await executor.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});

describe('Managed Tool executor shutdown', () => {
  it('refuses an original file-history snapshot during ordinary shutdown', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'qwen-worker-history-close-'),
    );
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(directory, 'global'),
    );
    const resolver = vi.fn(async () => ({
      sessionId: reference.sessionId,
      directory,
      admitsDirectory: () => true,
      tools: new Map(),
    }));
    const executor = new ManagedToolExecutor(resolver);
    try {
      await executor.controlFileHistory('owner-a', reference.sessionId, {
        kind: 'raw-file-history',
        action: 'bind',
        state: null,
      });
      await executor.close();
      expect(executor.isAdmissionSealed).toBe(false);
      await expect(
        executor.controlFileHistory('owner-a', reference.sessionId, {
          kind: 'raw-file-history',
          action: 'snapshot',
        }),
      ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
      expect(resolver).toHaveBeenCalledTimes(1);
    } finally {
      await executor.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['v2-lookup', 'v3-lookup', 'v3-capture'] as const)(
    'waits for %s before returning, without starting a tool',
    async (point) => {
      const entered = deferred();
      const gate = deferred();
      const build = vi.fn(() => {
        throw new Error('No tool may start after shutdown.');
      });
      const tools: ManagedToolSet = {
        sessionId: reference.sessionId,
        admitsDirectory: () => true,
        tools: new Map([
          [
            'run_shell_command',
            {
              validateToolParams: () => null,
              build,
            } as unknown as AnyDeclarativeTool,
          ],
        ]),
      };
      const prepare = vi.fn(async () => {
        if (point === 'v3-capture') {
          entered.resolve();
          await gate.promise;
        }
        return { identity: {}, sink: {} } as Awaited<
          ReturnType<ManagedShellCapturePublisher['prepare']>
        >;
      });
      const executor = new ManagedToolExecutor(
        async () => {
          if (point !== 'v3-capture') {
            entered.resolve();
            await gate.promise;
          }
          return tools;
        },
        { prepare },
      );
      const request =
        point === 'v2-lookup'
          ? executor.execute(reference, 'run_shell_command', input)
          : executor.executeV3({
              reference,
              capture,
              toolName: 'run_shell_command',
              input,
            });
      const refused = request.catch((error: unknown) => error);
      await entered.promise;
      let closed = false;
      const closing = executor.close().then(() => {
        closed = true;
      });
      try {
        await flush();
        expect(closed).toBe(false);
        expect(build).not.toHaveBeenCalled();
      } finally {
        gate.resolve();
      }
      expect(await refused).toBeInstanceOf(ManagedToolUnavailableError);
      await closing;
      expect(closed).toBe(true);
      expect(build).not.toHaveBeenCalled();
      expect(prepare).toHaveBeenCalledTimes(point === 'v3-capture' ? 1 : 0);
      expect(executor.statusV3(reference).state).toBe('unknown');
    },
  );

  it('does not create a new MCP invocation after its lookup resumes during shutdown', async () => {
    const entered = deferred();
    const gate = deferred();
    const mcp = new ManagedMcpRuntime(
      {
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        workspaceGeneration: '1',
      },
      async () => '/fixture',
      { version: 1, servers: [] },
    );
    const invoke = vi.spyOn(mcp, 'invokeTool');
    const executor = new ManagedToolExecutor(
      async () => {
        entered.resolve();
        await gate.promise;
        return {
          sessionId: reference.sessionId,
          admitsDirectory: () => true,
          tools: new Map(),
        };
      },
      undefined,
      mcp,
    );
    const request = executor.execute(reference, 'managed_mcp_call', {});
    const refused = request.catch((error: unknown) => error);
    await entered.promise;
    let closed = false;
    const closing = executor.close().then(() => {
      closed = true;
    });
    try {
      await flush();
      expect(closed).toBe(false);
    } finally {
      gate.resolve();
    }
    expect(await refused).toBeInstanceOf(ManagedToolUnavailableError);
    await closing;
    expect(invoke).not.toHaveBeenCalled();
    expect(executor.status(reference)).toBeNull();
  });

  it('waits for an admitted file-history lookup and does not initialize a history after shutdown', async () => {
    const entered = deferred();
    const gate = deferred();
    const ready = vi.spyOn(ManagedRuntimeFileHistory.prototype, 'ready');
    const executor = new ManagedToolExecutor(async () => {
      entered.resolve();
      await gate.promise;
      return {
        sessionId: reference.sessionId,
        directory: '/fixture',
        admitsDirectory: () => true,
        tools: new Map(),
      };
    });
    const request = executor.controlFileHistory(
      'session-a',
      reference.sessionId,
      { kind: 'raw-file-history', action: 'bind', state: null },
    );
    const refused = request.catch((error: unknown) => error);
    await entered.promise;
    let closed = false;
    const closing = executor.close().then(() => {
      closed = true;
    });
    try {
      await flush();
      expect(closed).toBe(false);
    } finally {
      gate.resolve();
    }
    expect(await refused).toBeInstanceOf(ManagedToolUnavailableError);
    await closing;
    expect(ready).not.toHaveBeenCalled();
  });

  it('aborts an original execution and waits for its terminal observation', async () => {
    const entered = deferred();
    const gate = deferred();
    let signal: AbortSignal | undefined;
    const tool = {
      build: () => ({
        execute: async (abort: AbortSignal) => {
          signal = abort;
          entered.resolve();
          await gate.promise;
          return {
            llmContent: 'original result',
            returnDisplay: 'original result',
          };
        },
      }),
    } as unknown as AnyDeclarativeTool;
    const executor = new ManagedToolExecutor(async () => ({
      sessionId: reference.sessionId,
      admitsDirectory: () => true,
      tools: new Map([['read_file', tool]]),
    }));
    const request = executor.execute(reference, 'read_file', {});
    await entered.promise;
    let closed = false;
    const closing = executor.close().then(() => {
      closed = true;
    });
    try {
      await flush();
      expect(signal?.aborted).toBe(true);
      expect(closed).toBe(false);
      expect(executor.status(reference)?.state).toBe('executing');
      await expect(
        executor.execute({ ...reference, callId: 'new-call' }, 'read_file', {}),
      ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
    } finally {
      gate.resolve();
    }
    await request;
    await closing;
    expect(executor.status(reference)?.state).toBe('settled');
    expect(executor.status(reference)?.result?.responseParts).toEqual([
      { type: 'text', text: 'original result' },
    ]);
  });
});

const csiAckFixture = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-csi-worker-ack-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  boot: ManagedCsiBoot;
  expectedPod: ManagedCsiPodIdentity;
  input: Record<string, unknown>;
  request: ManagedCsiAckRequest;
  response: ManagedCsiAckResponse;
  capture: LocalShellCaptureRequest['capture'];
};

async function originalCsiExecutor(
  fixture = structuredClone(csiAckFixture),
  outcome:
    | 'complete'
    | 'partial'
    | 'blocked'
    | 'unknown'
    | 'missing_manifest'
    | 'not_started' = 'complete',
  beforeExecute?: () => Promise<void>,
  accept?: ManagedShellCapturePublisher['accept'],
  retiresOnDrainProof = false,
) {
  const identity = { ...fixture.response.captureIdentity };
  const manifest = { ...fixture.request.acknowledgement.manifest };
  const finalize = vi.fn(async (): Promise<ToolResultEnvelope> => {
    if (outcome === 'unknown') throw new Error('capture failed');
    return {
      executionStatus: outcome === 'not_started' ? 'not_started' : 'success',
      responseParts: [],
      capture: {
        captureStatus: outcome === 'partial' ? 'partial' : 'complete',
        captureReason: outcome === 'partial' ? 'storage_failed' : null,
        manifest: outcome === 'missing_manifest' ? null : manifest,
        deliveryStatus: outcome === 'blocked' ? 'blocked' : 'pending',
        previewTruncated: false,
      },
    };
  });
  const execute = vi.fn(async () => {
    await beforeExecute?.();
    return { llmContent: 'original result', returnDisplay: 'original result' };
  });
  const resolver = vi.fn(async () => ({
    sessionId: fixture.request.reference.sessionId,
    admitsDirectory: () => true,
    tools: new Map([
      [
        'run_shell_command',
        {
          validateToolParams: () => null,
          build: () => ({ execute }),
        } as unknown as AnyDeclarativeTool,
      ],
    ]),
  }));
  const sink = { identity, finalize } as unknown as ManagedShellCaptureSink;
  const prepare = vi.fn(async () => ({
    identity: { ...identity, captureId: 'unused-prepared-id' },
    sink,
  }));
  const executor = new ManagedToolExecutor(resolver, {
    prepare,
    hasInstalledPublication: true,
    ...(accept ? { accept } : {}),
    ...(retiresOnDrainProof ? { retiresOnDrainProof } : {}),
  });
  const resultPromise = executor.executeV3({
    reference: fixture.request.reference,
    capture: fixture.capture,
    toolName: 'run_shell_command',
    input: fixture.input,
  });
  if (!beforeExecute) await resultPromise;
  return {
    fixture,
    executor,
    identity,
    manifest,
    sink,
    resolver,
    prepare,
    execute,
    finalize,
    resultPromise,
  };
}

describe('a capture lane that retires on its own drain proof', () => {
  it('drops the acknowledgement blocker but keeps every other lifecycle gate', async () => {
    const { executor, fixture } = await originalCsiExecutor(
      undefined,
      'complete',
      undefined,
      undefined,
      true,
    );
    executor.sealAdmission(fixture.request.retirementId);
    const observed = executor.getDrainObservation(fixture.request.retirementId);
    // The external worker holds no control-plane credential, so no ACK ever
    // reaches its journal: requiring one would refuse every close.
    expect(observed.blockers).not.toContain('capture_uncommitted');
    expect(observed.workState).toBe('BLOCKED');
    for (const blocker of [
      'shell_lifecycle_unqualified',
      'capture_preparation_unqualified',
      'publication_lifecycle_unqualified',
    ])
      expect(observed.blockers).toContain(blocker);
  });

  it('still refuses an incomplete capture, which no drain could publish', async () => {
    const { executor, fixture } = await originalCsiExecutor(
      undefined,
      'partial',
      undefined,
      undefined,
      true,
    );
    executor.sealAdmission(fixture.request.retirementId);
    const observed = executor.getDrainObservation(fixture.request.retirementId);
    expect(observed.blockers).toContain('capture_incomplete');
    expect(observed.blockers).not.toContain('capture_uncommitted');
    expect(observed.workState).toBe('BLOCKED');
  });
});

describe('original CSI worker synchronous ACK confirmation', () => {
  it('confirms the actual sink identity, preserves lifecycle blockers and never starts new work', async () => {
    const original = await originalCsiExecutor();
    const { executor, fixture } = original;
    const boot = parseManagedCsiBoot(fixture.boot);
    executor.sealAdmission(fixture.request.retirementId);
    const before = executor.getDrainObservation(fixture.request.retirementId);
    const confirmed = executor.acknowledgeOriginalCsi(
      fixture.request,
      boot,
      fixture.expectedPod,
    );
    expect(confirmed.response).toEqual(fixture.response);
    expect(JSON.parse(confirmed.json)).toEqual(confirmed.response);
    expect(confirmed.response.captureIdentity.captureId).toBe(
      original.sink.identity.captureId,
    );
    expect(confirmed.response.captureIdentity.sessionId).not.toBe(
      fixture.request.reference.sessionId,
    );
    expect(confirmed.response.captureIdentity.turnId).not.toBe(
      fixture.request.reference.promptId,
    );
    expect(
      executor.statusV3(fixture.request.reference).result?.capture
        ?.deliveryStatus,
    ).toBe('committed');
    expect(
      executor.acknowledgeOriginalCsi(
        fixture.request,
        boot,
        fixture.expectedPod,
      ),
    ).toEqual(confirmed);
    const after = executor.getDrainObservation(fixture.request.retirementId);
    expect(before.blockers).toContain('capture_uncommitted');
    expect(after.blockers).not.toContain('capture_uncommitted');
    expect(after.workState).toBe('BLOCKED');
    for (const blocker of [
      'shell_lifecycle_unqualified',
      'capture_preparation_unqualified',
      'publication_lifecycle_unqualified',
    ])
      expect(after.blockers).toContain(blocker);
    expect(original.resolver).toHaveBeenCalledTimes(1);
    expect(original.prepare).toHaveBeenCalledTimes(1);
    expect(original.execute).toHaveBeenCalledTimes(1);
    expect(original.finalize).toHaveBeenCalledTimes(1);
    expect(confirmed.json).not.toContain(boot.context.token);
  });

  it('accepts semantically equal reordered first ACK and preserves the original manifest order', async () => {
    const { executor, fixture, manifest } = await originalCsiExecutor();
    const reorderedManifest = Object.fromEntries(
      Object.entries(manifest).reverse(),
    );
    const request = parseManagedCsiAckRequest(
      {
        ...fixture.request,
        acknowledgement: {
          ...fixture.request.acknowledgement,
          manifest: reorderedManifest,
        },
      },
      fixture.boot,
      fixture.expectedPod,
    );
    executor.sealAdmission(request.retirementId);
    const setter = vi.spyOn(executor, 'acknowledgeV3');
    expect(
      executor.acknowledgeOriginalCsi(
        request,
        fixture.boot,
        fixture.expectedPod,
      ).response,
    ).toEqual(fixture.response);
    expect(setter.mock.calls[0][1].manifest).toBe(manifest);
    expect(Object.keys(manifest)).toEqual(
      Object.keys(fixture.request.acknowledgement.manifest),
    );
  });

  it('replays an earlier ordinary ACK using its unchanged stored object and property order', async () => {
    const { executor, fixture, manifest } = await originalCsiExecutor();
    const receipt = {
      historyRevision: 7,
      deliveryStatus: 'committed' as const,
      manifest,
      executionCallId: fixture.capture.executionCallId,
    };
    executor.acknowledgeV3(fixture.request.reference, receipt);
    executor.sealAdmission(fixture.request.retirementId);
    const setter = vi.spyOn(executor, 'acknowledgeV3');
    expect(
      executor.acknowledgeOriginalCsi(
        fixture.request,
        fixture.boot,
        fixture.expectedPod,
      ).response,
    ).toEqual(fixture.response);
    expect(setter).not.toHaveBeenCalled();
    expect(Object.keys(receipt)).toEqual([
      'historyRevision',
      'deliveryStatus',
      'manifest',
      'executionCallId',
    ]);
    expect(() =>
      executor.acknowledgeOriginalCsi(
        {
          ...fixture.request,
          acknowledgement: {
            ...fixture.request.acknowledgement,
            historyRevision: 8,
          },
        },
        fixture.boot,
        fixture.expectedPod,
      ),
    ).toThrow(ManagedCsiAckRequestError);
  });

  it('confirms a semantically identical automatic accept receipt without rewriting its manifest order', async () => {
    const receipt = {
      ...csiAckFixture.request.acknowledgement,
      outcomeRef: {
        resourceId: 'outcome-a',
        kind: 'managed-tool-outcome',
        schemaVersion: 1,
        byteLength: 512,
        digest: 'c'.repeat(64),
      },
      manifest: Object.fromEntries(
        Object.entries(
          csiAckFixture.request.acknowledgement.manifest,
        ).reverse(),
      ) as ManagedCsiAckRequest['acknowledgement']['manifest'],
    };
    const accept = vi.fn(async () => receipt);
    const { executor, fixture, manifest } = await originalCsiExecutor(
      undefined,
      'complete',
      undefined,
      accept,
    );
    expect(
      executor.statusV3(fixture.request.reference).result?.capture
        ?.deliveryStatus,
    ).toBe('committed');
    expect(() =>
      executor.acknowledgeV3(fixture.request.reference, receipt),
    ).toThrow(ManagedToolConflictError);
    executor.sealAdmission(fixture.request.retirementId);
    const setter = vi.spyOn(executor, 'acknowledgeV3');
    expect(
      executor.acknowledgeOriginalCsi(
        fixture.request,
        fixture.boot,
        fixture.expectedPod,
      ).response,
    ).toEqual(fixture.response);
    expect(setter).not.toHaveBeenCalled();
    expect(Object.keys(receipt.manifest)).toEqual(
      Object.keys(fixture.request.acknowledgement.manifest).reverse(),
    );
    expect(Object.keys(manifest)).toEqual(
      Object.keys(fixture.request.acknowledgement.manifest),
    );
    expect(accept).toHaveBeenCalledTimes(1);
  });

  it.each([
    'partial',
    'blocked',
    'unknown',
    'missing_manifest',
    'not_started',
  ] as const)('refuses original %s without writing an ACK', async (outcome) => {
    const { executor, fixture } = await originalCsiExecutor(undefined, outcome);
    executor.sealAdmission(fixture.request.retirementId);
    const before = executor.statusV3(fixture.request.reference);
    const setter = vi.spyOn(executor, 'acknowledgeV3');
    expect(() =>
      executor.acknowledgeOriginalCsi(
        fixture.request,
        fixture.boot,
        fixture.expectedPod,
      ),
    ).toThrow(ManagedCsiAckRequestError);
    expect(setter).not.toHaveBeenCalled();
    expect(executor.statusV3(fixture.request.reference)).toEqual(before);
  });

  it.each([
    'tenantId',
    'sessionId',
    'turnId',
    'executionCallId',
    'bindingGeneration',
    'callId',
    'invocationDigest',
    'captureId',
    'revision',
  ] as const)('refuses damaged actual capture identity %s', async (field) => {
    const { executor, fixture, identity } = await originalCsiExecutor();
    const damaged = identity as unknown as Record<string, unknown>;
    damaged[field] =
      field === 'revision'
        ? 2
        : field === 'bindingGeneration'
          ? '10'
          : field === 'invocationDigest'
            ? 'c'.repeat(64)
            : field === 'captureId'
              ? 'INVALID'
              : 'crossed-original';
    executor.sealAdmission(fixture.request.retirementId);
    const setter = vi.spyOn(executor, 'acknowledgeV3');
    expect(() =>
      executor.acknowledgeOriginalCsi(
        fixture.request,
        fixture.boot,
        fixture.expectedPod,
      ),
    ).toThrow(ManagedCsiAckRequestError);
    expect(setter).not.toHaveBeenCalled();
    expect(
      executor.statusV3(fixture.request.reference).result?.capture
        ?.deliveryStatus,
    ).toBe('pending');
  });

  it('refuses an unsealed, missing, restarted or v2 entry without treating absence as confirmation', async () => {
    const { executor, fixture } = await originalCsiExecutor();
    const confirm = (worker: ManagedToolExecutor, request = fixture.request) =>
      worker.acknowledgeOriginalCsi(request, fixture.boot, fixture.expectedPod);
    expect(() => confirm(executor)).toThrow(ManagedCsiAckRequestError);
    executor.sealAdmission(fixture.request.retirementId);
    expect(() =>
      confirm(executor, {
        ...fixture.request,
        retirementId: '550e8400-e29b-41d4-a716-446655440001',
      }),
    ).toThrow(ManagedCsiAckRequestError);
    for (const field of ['sessionId', 'promptId', 'callId'] as const)
      expect(() =>
        confirm(executor, {
          ...fixture.request,
          reference: { ...fixture.request.reference, [field]: 'replacement' },
        }),
      ).toThrow(ManagedCsiAckRequestError);
    expect(() =>
      confirm(executor, {
        ...fixture.request,
        acknowledgement: {
          ...fixture.request.acknowledgement,
          executionCallId: 'replacement',
        },
      }),
    ).toThrow(ManagedCsiAckRequestError);
    const restarted = new ManagedToolExecutor(async () => undefined);
    restarted.sealAdmission(fixture.request.retirementId);
    expect(() => confirm(restarted)).toThrow(ManagedCsiAckRequestError);
    const v2 = new ManagedToolExecutor(async () => ({
      sessionId: fixture.request.reference.sessionId,
      admitsDirectory: () => true,
      tools: new Map([
        [
          'read_file',
          {
            build: () => ({
              execute: async () => ({ llmContent: 'v2', returnDisplay: 'v2' }),
            }),
          } as unknown as AnyDeclarativeTool,
        ],
      ]),
    }));
    await v2.execute(fixture.request.reference, 'read_file', {});
    v2.sealAdmission(fixture.request.retirementId);
    expect(() => confirm(v2)).toThrow(ManagedCsiAckRequestError);
  });

  it('refuses executing and cancel_requested original entries then allows their real settled result', async () => {
    const entered = deferred();
    const gate = deferred();
    const { executor, fixture, resultPromise } = await originalCsiExecutor(
      undefined,
      'complete',
      async () => {
        entered.resolve();
        await gate.promise;
      },
    );
    await entered.promise;
    executor.sealAdmission(fixture.request.retirementId);
    expect(executor.statusV3(fixture.request.reference).state).toBe(
      'executing',
    );
    const confirm = () =>
      executor.acknowledgeOriginalCsi(
        fixture.request,
        fixture.boot,
        fixture.expectedPod,
      );
    expect(confirm).toThrow(ManagedCsiAckRequestError);
    expect(executor.cancelV3(fixture.request.reference).state).toBe(
      'cancel_requested',
    );
    expect(confirm).toThrow(ManagedCsiAckRequestError);
    gate.resolve();
    await resultPromise;
    expect(executor.statusV3(fixture.request.reference).state).toBe('settled');
    expect(confirm().response.state).toBe('ACKNOWLEDGED');
  });

  it('refuses a complete prospective response over 16 KiB before the generic ACK setter', async () => {
    const fixture = structuredClone(csiAckFixture);
    fixture.boot = {
      ...fixture.boot,
      context: { ...fixture.boot.context, mountRoot: '/' + '"'.repeat(2047) },
    };
    fixture.boot = {
      ...fixture.boot,
      storage: {
        ...fixture.boot.storage,
        clusterDomain: '界'.repeat(256),
        backendDomain: '界'.repeat(256),
        volumeHandle: '界'.repeat(512),
        pvcUid: '界'.repeat(128),
        pvUid: '界'.repeat(128),
      },
    };
    const hash = createHash('sha256');
    for (const field of [
      'qwen-csi-physical/1',
      fixture.boot.storage.backendDomain,
      fixture.boot.storage.driver,
      fixture.boot.storage.volumeHandle,
    ]) {
      const bytes = Buffer.from(field);
      const size = Buffer.alloc(4);
      size.writeUInt32BE(bytes.length);
      hash.update(size).update(bytes);
    }
    fixture.boot = {
      ...fixture.boot,
      storage: { ...fixture.boot.storage, physicalKey: hash.digest('hex') },
    };
    const boot = parseManagedCsiBoot(fixture.boot);
    const longId = '\\'.repeat(512);
    fixture.request = {
      ...fixture.request,
      context: {
        ...fixture.request.context,
        mountRoot: boot.context.mountRoot,
      },
      storage: boot.storage,
      reference: {
        ...fixture.request.reference,
        sessionId: longId,
        promptId: longId,
        callId: longId,
      },
      acknowledgement: {
        ...fixture.request.acknowledgement,
        executionCallId: longId,
        manifest: {
          ...fixture.request.acknowledgement.manifest,
          resourceId: longId,
        },
      },
    };
    fixture.capture = {
      ...fixture.capture,
      sessionId: longId,
      turnId: longId,
      executionCallId: longId,
    };
    fixture.response = {
      ...fixture.request,
      state: 'ACKNOWLEDGED',
      captureIdentity: {
        ...fixture.response.captureIdentity,
        sessionId: longId,
        turnId: longId,
        executionCallId: longId,
        callId: longId,
      },
    };
    expect(
      Buffer.byteLength(JSON.stringify(fixture.request)),
    ).toBeLessThanOrEqual(16 * 1024);
    expect(Buffer.byteLength(JSON.stringify(fixture.response))).toBeGreaterThan(
      16 * 1024,
    );
    const { executor } = await originalCsiExecutor(fixture);
    executor.sealAdmission(fixture.request.retirementId);
    const setter = vi.spyOn(executor, 'acknowledgeV3');
    const before = executor.statusV3(fixture.request.reference);
    expect(() =>
      executor.acknowledgeOriginalCsi(
        fixture.request,
        boot,
        fixture.expectedPod,
      ),
    ).toThrow(ManagedCsiAckRequestError);
    expect(setter).not.toHaveBeenCalled();
    expect(executor.statusV3(fixture.request.reference)).toEqual(before);
  });
});

// #15076: `todo_write` runs in the Worker as per-Session bookkeeping under
// the Worker's own runtime directory. `web_fetch` is admitted as well, since
// it ships on `main`; this block covers only the todo tool.
describe('todo_write in the Worker', () => {
  let workspace: string;
  let runtimeDir: string;

  function reference(callId: string, input: unknown): ManagedToolReference {
    return {
      sessionId: 'session-15076',
      promptId: 'prompt-15076',
      callId,
      argsDigest: managedToolDigest(input as Record<string, unknown>),
    };
  }

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), 'qwen-15076-'));
    runtimeDir = await mkdtemp(path.join(tmpdir(), 'qwen-15076-runtime-'));
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(undefined);
    await rm(workspace, { recursive: true, force: true });
    await rm(runtimeDir, { recursive: true, force: true });
  });

  it('admits todo_write alongside the shipped web_fetch', () => {
    const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-15076');
    expect(exec.hasTool('todo_write')).toBe(true);
    // web_fetch ships on `main` independently of this profile.
    expect(exec.hasTool('web_fetch')).toBe(true);
  });

  it('keeps a task list across calls in one Session and refuses a cycle', async () => {
    const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-15076');
    const first = {
      todos: [
        { id: 'a', content: 'first', status: 'completed' as const },
        { id: 'b', content: 'second', status: 'in_progress' as const },
      ],
    };
    const created = await exec.execute(
      reference('todo-1', first),
      'todo_write',
      first,
    );
    expect(created.executionStatus).toBe('success');

    const second = {
      todos: [
        { id: 'a', content: 'first', status: 'completed' as const },
        { id: 'b', content: 'second', status: 'completed' as const },
      ],
    };
    const updated = await exec.execute(
      reference('todo-2', second),
      'todo_write',
      second,
    );
    expect(updated.executionStatus).toBe('success');

    const stored = JSON.parse(
      await readFile(
        path.join(runtimeDir, 'todos', 'session-15076.json'),
        'utf8',
      ),
    ) as { todos: Array<{ id: string; status: string }> };
    expect(stored.todos.map((todo) => [todo.id, todo.status])).toEqual([
      ['a', 'completed'],
      ['b', 'completed'],
    ]);

    const cycle = {
      todos: [
        { id: 'a', content: 'a', status: 'pending' as const, blockedBy: ['b'] },
        { id: 'b', content: 'b', status: 'pending' as const, blockedBy: ['a'] },
      ],
    };
    const refused = await exec.execute(
      reference('todo-3', cycle),
      'todo_write',
      cycle,
    );
    expect(refused.executionStatus).toBe('error');
    expect(refused.error?.message).toContain('cycle');
    await exec.close();
  });

  it('scrubs the runtime root from a failed write reported as success', async () => {
    // A file where the todos directory belongs makes the write fail. Core then
    // reports the failure inside a success-shaped result whose text names the
    // absolute runtime path, outside the tenant Workspace.
    await writeFile(path.join(runtimeDir, 'todos'), 'not a directory');
    const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-15076');
    const todos = { todos: [{ id: 'a', content: 'a', status: 'pending' }] };
    const result = await exec.execute(
      reference('todo-failed-write', todos),
      'todo_write',
      todos,
    );
    const text = (result.responseParts as Array<{ text?: string }>)
      .map((part) => part.text ?? '')
      .join('');
    expect(result.executionStatus).toBe('success');
    expect(text).toContain('Failed to modify todos');
    expect(text).not.toContain(runtimeDir);
    await exec.close();
  });
});

// A Hosted Session declares no record_artifact and the Worker forwards no
// artifact metadata, so no Worker result may ask the model to record one.
describe.skipIf(process.platform === 'win32')(
  'record_artifact guidance in the Worker',
  () => {
    let workspace: string;
    let runtimeDir: string;

    function reference(callId: string, input: unknown): ManagedToolReference {
      return {
        sessionId: 'session-artifact',
        promptId: 'prompt-artifact',
        callId,
        argsDigest: managedToolDigest(input as Record<string, unknown>),
      };
    }

    async function resultText(
      exec: ManagedToolExecutor,
      callId: string,
      toolName: string,
      input: Record<string, unknown>,
    ): Promise<string> {
      const result = await exec.execute(
        reference(callId, input),
        toolName,
        input,
      );
      expect(result.executionStatus).toBe('success');
      return (result.responseParts as Array<{ text?: string }>)
        .map((part) => part.text ?? '')
        .join('');
    }

    beforeEach(async () => {
      workspace = await mkdtemp(path.join(tmpdir(), 'qwen-artifact-'));
      runtimeDir = await mkdtemp(path.join(tmpdir(), 'qwen-artifact-runtime-'));
      Storage.setRuntimeBaseDir(runtimeDir);
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      Storage.setRuntimeBaseDir(undefined);
      await rm(workspace, { recursive: true, force: true });
      await rm(runtimeDir, { recursive: true, force: true });
    });

    it.each(['', '1'])(
      'keeps the command header and omits artifact guidance from a Shell result (QWEN_CODE_ENABLE_ARTIFACT=%j)',
      async (flag) => {
        vi.stubEnv('QWEN_CODE_ENABLE_ARTIFACT', flag);
        const exec = ManagedToolExecutor.forWorkspace(
          workspace,
          'session-artifact',
        );
        bashParserCalls.length = 0;
        const text = await resultText(exec, 'shell', 'run_shell_command', {
          command: 'echo hello > notes.md',
        });
        expect(await readFile(path.join(workspace, 'notes.md'), 'utf8')).toBe(
          'hello\n',
        );
        expect(text).toMatch(/^Command: echo hello > notes\.md\nDirectory: /);
        expect(text).not.toContain('record_artifact');
        // The reminder was the only reason this path parsed the command, and
        // loading the parser is what grows each resident Worker.
        expect(bashParserCalls).toEqual([]);
        await exec.close();
      },
    );

    it.each(['', '1'])(
      'does not claim a written or edited Markdown file was recorded (QWEN_CODE_ENABLE_ARTIFACT=%j)',
      async (flag) => {
        vi.stubEnv('QWEN_CODE_ENABLE_ARTIFACT', flag);
        const exec = ManagedToolExecutor.forWorkspace(
          workspace,
          'session-artifact',
        );
        const file = path.join(workspace, 'report.md');
        const written = await resultText(exec, 'write', 'write_file', {
          file_path: file,
          content: '# Report\n',
        });
        const edited = await resultText(exec, 'edit', 'edit', {
          file_path: file,
          old_string: '# Report',
          new_string: '# Final report',
        });
        expect(await readFile(file, 'utf8')).toBe('# Final report\n');
        const claim = formatRecordArtifactReminder('report.md');
        expect(written).not.toContain(claim);
        expect(edited).not.toContain(claim);
        await exec.close();
      },
    );
  },
);

// The route-level fixtures cannot express these geometries (a Session root is
// always a deep unique tmpdir path), so the anchoring invariants are pinned
// against the function directly.
describe('relativizeGlobText', () => {
  it('strips the root at token starts but keeps a tail that repeats it', () => {
    // The hit carries the root string twice: once as the path prefix and once
    // as a real directory tail ('backup/srv/api' — a directory named srv
    // holding a file named api). Eating the tail is the corruption the
    // leading boundary exists to prevent.
    const text =
      'Found 1 file(s) matching "**/*" within /srv/api\n---\n/srv/api/backup/srv/api';
    expect(relativizeGlobText(text, '/srv/api')).toBe(
      'Found 1 file(s) matching "**/*" within .\n---\nbackup/srv/api',
    );
  });

  it('does not fuse a nested directory whose name repeats the root tail', () => {
    // The R2-1 shape: '/app/src/app/component.ts' must become
    // 'src/app/component.ts', never 'srccomponent.ts'.
    const text = '/app/src/app/component.ts';
    expect(relativizeGlobText(text, '/app')).toBe('src/app/component.ts');
  });

  it('keeps the echoed pattern verbatim for a root of /', () => {
    // The degenerate root is both the boundary and every path's prefix: the
    // rewrite must stand down rather than eat the pattern's separators.
    const text =
      'Found 3 file(s) matching "etc*/host*" within /\n---\netc/hosts\netc/hostname';
    expect(relativizeGlobText(text, '/')).toBe(text);
  });
});

describe('readWorkspaceContext', () => {
  it('does not promote a sibling Session file through an in-mount symlink', async () => {
    // Two Sessions share one mount. Session 1's AGENTS.md is a symlink to
    // Session 2's: its realpath stays inside the mount root, so a boundary at
    // the mount would admit the sibling's text into Session 1's instruction.
    const mount = await mkdtemp(path.join(os.tmpdir(), 'ctx-mount-'));
    try {
      const session1 = path.join(mount, 'session-1');
      const session2 = path.join(mount, 'session-2');
      await mkdir(session1);
      await mkdir(session2);
      await writeFile(path.join(session2, 'AGENTS.md'), 'sibling text');
      await writeFile(path.join(session1, 'QWEN.md'), 'own text');
      await symlink(
        path.join(session2, 'AGENTS.md'),
        path.join(session1, 'AGENTS.md'),
      );

      const toolSet: ManagedToolSet = {
        sessionId: 'session-1',
        directory: session1,
        workspaceRoot: mount,
        tools: new Map(),
        admitsDirectory: () => true,
      };
      const executor = new ManagedToolExecutor(async () => toolSet);
      const { files } = await executor.readWorkspaceContext('session-1');

      expect(files.map((file) => file.name)).toEqual(['QWEN.md']);
      expect(files[0]?.text).toBe('own text');
      expect(files.some((file) => file.text.includes('sibling text'))).toBe(
        false,
      );
    } finally {
      await rm(mount, { recursive: true, force: true });
    }
  });

  it('does not promote a sibling Session file when the caller is bound at the mount root', async () => {
    // The ordinary Workspace selection omits `cwd_relative`, so the Session
    // directory IS the mount and the realpath escape test confines nothing:
    // `<root>/AGENTS.md -> b/AGENTS.md` stays inside the boundary. Only the
    // ownership arm the file tools already consult refuses it, and `read_file`
    // of the very same path does refuse it.
    const mount = await mkdtemp(path.join(os.tmpdir(), 'ctx-root-'));
    try {
      const sibling = path.join(mount, 'b');
      await mkdir(sibling);
      await writeFile(path.join(sibling, 'AGENTS.md'), 'sibling private rules');
      await writeFile(path.join(mount, 'QWEN.md'), 'own text');
      await symlink(
        path.join(sibling, 'AGENTS.md'),
        path.join(mount, 'AGENTS.md'),
      );

      const toolSet: ManagedToolSet = {
        sessionId: 'session-root',
        directory: mount,
        workspaceRoot: mount,
        tools: new Map(),
        admitsDirectory: () => true,
      };
      // Mirrors the supplier in managed-context-worker.ts: a binding at the
      // mount root owns nothing, a caller bound there has no private estate.
      // The executor feeds this arm realpath-resolved paths only, so the
      // fixture's estate is compared in the same domain — on macOS tmpdir
      // is a symlink layer and the two spellings never compare equal.
      const siblingReal = await fs.promises.realpath(sibling);
      const mountReal = await fs.promises.realpath(mount);
      const installations = new Map([['session-b', siblingReal]]);
      const contains = (directory: string, target: string): boolean => {
        const relative = path.relative(directory, target);
        return (
          relative !== '..' &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative)
        );
      };
      const ownsAnotherSessionDir = async (
        sessionId: string,
        realPath: string,
        ownDirectory: string,
      ): Promise<boolean> => {
        const ownEstate =
          contains(ownDirectory, realPath) && ownDirectory !== mountReal;
        for (const [otherId, directory] of installations) {
          if (otherId === sessionId || directory === mountReal) continue;
          if (!contains(directory, realPath)) continue;
          if (
            !ownEstate ||
            (directory !== ownDirectory && contains(ownDirectory, directory))
          )
            return true;
        }
        return false;
      };
      const executor = new ManagedToolExecutor(
        async () => toolSet,
        undefined,
        undefined,
        undefined,
        ownsAnotherSessionDir,
      );

      const { files } = await executor.readWorkspaceContext('session-root');

      expect(files.map((file) => file.name)).toEqual(['QWEN.md']);
      expect(files.some((file) => file.text.includes('sibling private'))).toBe(
        false,
      );
    } finally {
      await rm(mount, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasMkfifo)(
    'skips a FIFO at an instruction name instead of blocking on it',
    async () => {
      // `fs.readFile` on a FIFO blocks in open(2) forever: the control never
      // answers, and each later attachment pins another threadpool thread.
      const directory = await mkdtemp(path.join(os.tmpdir(), 'ctx-fifo-'));
      const fifo = path.join(directory, 'AGENTS.md');
      let unblock: number | undefined;
      try {
        await writeFile(path.join(directory, 'QWEN.md'), 'own text');
        execFileSync('mkfifo', [fifo]);

        const toolSet: ManagedToolSet = {
          sessionId: 'session-1',
          directory,
          workspaceRoot: directory,
          tools: new Map(),
          admitsDirectory: () => true,
        };
        const executor = new ManagedToolExecutor(async () => toolSet);

        // Raced so that a regression fails the case instead of hanging the
        // suite; a stuck reader is released before the assertion throws.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const blocked = new Promise<'blocked'>((resolve) => {
          timer = setTimeout(() => resolve('blocked'), 5000);
        });
        const outcome = await Promise.race([
          executor.readWorkspaceContext('session-1'),
          blocked,
        ]);
        clearTimeout(timer);
        if (outcome === 'blocked') {
          unblock = fs.openSync(fifo, 'w');
          throw new Error(
            'readWorkspaceContext blocked on a FIFO instead of skipping it',
          );
        }

        expect(outcome.files.map((file) => file.name)).toEqual(['QWEN.md']);
      } finally {
        if (unblock !== undefined) fs.closeSync(unblock);
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('reads only the prefix that can fill the character cap', async () => {
    // The cap bounds the reply, not the allocation: a sparse 400 Mi file costs
    // no disk and still materialised in full, in the worker every Session on
    // that runtime shares.
    const directory = await mkdtemp(path.join(os.tmpdir(), 'ctx-cap-'));
    const budget = MANAGED_WORKSPACE_CONTEXT_FILE_CHARS * 4;
    const overBudget = path.join(directory, 'AGENTS.md');
    const readFileSpy = vi.spyOn(fs.promises, 'readFile');
    const openSpy = vi.spyOn(fs.promises, 'open');
    try {
      await writeFile(path.join(directory, 'QWEN.md'), 'own text');
      await writeFile(overBudget, 'a'.repeat(budget + 4096));

      const toolSet: ManagedToolSet = {
        sessionId: 'session-1',
        directory,
        workspaceRoot: directory,
        tools: new Map(),
        admitsDirectory: () => true,
      };
      const executor = new ManagedToolExecutor(async () => toolSet);
      const { files } = await executor.readWorkspaceContext('session-1');

      // The reply is unchanged: same names, same capped length, same note.
      expect(files.map((file) => file.name)).toEqual(['QWEN.md', 'AGENTS.md']);
      expect(files[1]?.text).toHaveLength(MANAGED_WORKSPACE_CONTEXT_FILE_CHARS);
      expect(files[1]?.text).toContain('[Truncated');
      expect(files[0]?.text).toBe('own text');
      // An over-budget file is never handed to a whole-file read; a small one
      // still is, so the prefix path stays size-conditional. The executor
      // resolves before it reads, so the spy target is the realpath spelling
      // (macOS tmpdir is a symlink layer).
      const overBudgetReal = await fs.promises.realpath(overBudget);
      const smallReal = await fs.promises.realpath(
        path.join(directory, 'QWEN.md'),
      );
      expect(
        readFileSpy.mock.calls.filter(([target]) => target === overBudgetReal),
      ).toEqual([]);
      expect(
        readFileSpy.mock.calls.filter(([target]) => target === smallReal),
      ).toHaveLength(1);
      expect(
        openSpy.mock.calls.filter(([target]) => target === overBudgetReal),
      ).toHaveLength(1);
    } finally {
      readFileSpy.mockRestore();
      openSpy.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses a Session directory that no longer resolves', async () => {
    // The realpath that establishes the boundary runs outside the per-file
    // try. A directory removed after the tool set was built must answer the
    // declared error: a raw ENOENT reaches the worker's catch-all, which
    // forwards `error.message` — the runtime host's absolute path — to the
    // Broker as a 409 provider failure.
    const mount = await mkdtemp(path.join(os.tmpdir(), 'ctx-gone-'));
    const directory = path.join(mount, 'session-1');
    try {
      await mkdir(directory);
      await writeFile(path.join(directory, 'QWEN.md'), 'own text');
      await rm(directory, { recursive: true, force: true });

      const toolSet: ManagedToolSet = {
        sessionId: 'session-1',
        directory,
        workspaceRoot: mount,
        tools: new Map(),
        admitsDirectory: () => true,
      };
      const executor = new ManagedToolExecutor(async () => toolSet);
      const pending = executor.readWorkspaceContext('session-1');

      await expect(pending).rejects.toBeInstanceOf(ManagedToolUnavailableError);
      await expect(pending).rejects.toThrow(
        'Workspace context is unavailable.',
      );
    } finally {
      await rm(mount, { recursive: true, force: true });
    }
  });

  it('refuses the read once admission is sealed', async () => {
    // A worker that has begun retiring starts no new filesystem work; its
    // sibling control op refuses in the same state.
    const directory = await mkdtemp(path.join(os.tmpdir(), 'ctx-sealed-'));
    try {
      await writeFile(path.join(directory, 'QWEN.md'), 'own text');

      const toolSet: ManagedToolSet = {
        sessionId: 'session-1',
        directory,
        workspaceRoot: directory,
        tools: new Map(),
        admitsDirectory: () => true,
      };
      const executor = new ManagedToolExecutor(async () => toolSet);
      executor.sealAdmission(retirementId);

      await expect(
        executor.readWorkspaceContext('session-1'),
      ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses a tool set that has retired', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'ctx-retired-'));
    try {
      await writeFile(path.join(directory, 'QWEN.md'), 'own text');

      const toolSet: ManagedToolSet = {
        sessionId: 'session-1',
        directory,
        workspaceRoot: directory,
        tools: new Map(),
        admitsDirectory: () => true,
        isActive: () => false,
      };
      const executor = new ManagedToolExecutor(async () => toolSet);

      await expect(
        executor.readWorkspaceContext('session-1'),
      ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('counts an in-flight read as pending drain work', async () => {
    // The drain must not complete underneath a read this worker started.
    const directory = await mkdtemp(path.join(os.tmpdir(), 'ctx-drain-'));
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await writeFile(path.join(directory, 'QWEN.md'), 'own text');

      const toolSet: ManagedToolSet = {
        sessionId: 'session-1',
        directory,
        workspaceRoot: directory,
        tools: new Map(),
        admitsDirectory: () => true,
      };
      const executor = new ManagedToolExecutor(async () => {
        await gate;
        return toolSet;
      });

      const pending = executor.readWorkspaceContext('session-1');
      executor.sealAdmission(retirementId);
      expect(executor.getDrainObservation(retirementId).pendingStarts).toBe(1);

      release();
      await expect(pending).rejects.toBeInstanceOf(ManagedToolUnavailableError);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('ManagedToolExecutor PDF page reads', () => {
  const markers = [
    'FIRST_PAGE_MARKER',
    'SECOND_PAGE_MARKER',
    'THIRD_PAGE_MARKER',
  ];
  let workspace: string;
  let runtimeDir: string;
  let executor: ManagedToolExecutor;

  function pdfFixture(): Buffer {
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>',
      ...markers.map(
        (_, index) =>
          `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 6 0 R >> >> /Contents ${7 + index} 0 R >>`,
      ),
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      ...markers.map((marker) => {
        const stream = `BT /F1 12 Tf 20 100 Td (${marker}) Tj ET`;
        return `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
      }),
    ];
    const offsets: number[] = [];
    let pdf = '%PDF-1.4\n';
    objects.forEach((object, index) => {
      offsets.push(Buffer.byteLength(pdf));
      pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    });
    const xref = Buffer.byteLength(pdf);
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    pdf += offsets
      .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
      .join('');
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(pdf);
  }

  beforeEach(async () => {
    workspace = fs.realpathSync(
      await mkdtemp(path.join(tmpdir(), 'qwen-managed-pdf-')),
    );
    runtimeDir = await mkdtemp(
      path.join(tmpdir(), 'qwen-managed-pdf-runtime-'),
    );
    Storage.setRuntimeBaseDir(runtimeDir);
    executor = ManagedToolExecutor.forWorkspace(workspace, 'pdf-session');
    await writeFile(path.join(workspace, 'document.pdf'), pdfFixture());
  });

  afterEach(async () => {
    await executor.close();
    unregisterSessionModel('pdf-session');
    unregisterSessionProjectDir('pdf-session');
    Storage.setRuntimeBaseDir(undefined);
    await rm(workspace, { recursive: true, force: true });
    await rm(runtimeDir, { recursive: true, force: true });
  });

  function read(input: Record<string, unknown>) {
    return executor.execute(
      {
        sessionId: 'pdf-session',
        promptId: 'pdf-prompt',
        callId: 'pdf-read',
        argsDigest: managedToolDigest(input),
      },
      'read_file',
      input,
    );
  }

  it('extracts only page 2 from a real three-page PDF', async ({ skip }) => {
    if (!(await isPdftotextAvailable())) return skip();
    const result = await read({ file_path: 'document.pdf', pages: '2' });
    expect(result.executionStatus).toBe('success');
    const output = JSON.stringify(result.responseParts);
    expect(output).toContain(markers[1]);
    expect(output).not.toContain(markers[0]);
    expect(output).not.toContain(markers[2]);
  });

  it.each([
    ['0', 'Invalid pages parameter'],
    ['3-1', 'Invalid pages parameter'],
    ['2-', 'Open-ended page ranges'],
    ['1-21', 'maximum of 20 pages'],
  ])(
    'rejects unsupported PDF pages %s through Core',
    async (pages, message) => {
      const result = await read({ file_path: 'document.pdf', pages });
      expect(result.executionStatus).toBe('error');
      expect(result.error?.message).toContain(message);
    },
  );

  it('retains text line selection when PDF pages are omitted with null', async () => {
    await writeFile(
      path.join(workspace, 'notes.txt'),
      'FIRST_TEXT_LINE\nSECOND_TEXT_LINE\nTHIRD_TEXT_LINE\n',
    );
    const result = await read({
      file_path: 'notes.txt',
      offset: 1,
      limit: 1,
      pages: null,
    });
    expect(result.executionStatus).toBe('success');
    const output = JSON.stringify(result.responseParts);
    expect(output).toContain('SECOND_TEXT_LINE');
    expect(output).not.toContain('FIRST_TEXT_LINE');
    expect(output).not.toContain('THIRD_TEXT_LINE');
  });
});

describe('ManagedToolExecutor acknowledgement', () => {
  const roots = new Set<string>();
  afterEach(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    roots.clear();
  });

  function workspace(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mtr-executor-'));
    roots.add(root);
    fs.writeFileSync(path.join(root, 'a.txt'), 'contents');
    return root;
  }

  const sessionReference = {
    sessionId: 'session-a',
    promptId: 'prompt-1',
    callId: 'call-1',
    argsDigest: createHash('sha256').update('args').digest('hex'),
  };

  it('executes web_fetch as text once without a worker model or host files', async () => {
    const root = workspace();
    const executor = ManagedToolExecutor.forWorkspace(root, 'runtime-01');
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<h1>Public docs</h1>', {
        headers: { 'Content-Type': 'text/html' },
      }),
    );
    const input = { url: 'https://8.8.8.8/docs', prompt: 'Summarize' };
    try {
      expect(executor.hasTool('web_fetch')).toBe(true);
      const result = await executor.execute(
        sessionReference,
        'web_fetch',
        input,
      );
      expect(result.executionStatus).toBe('success');
      expect(result.responseParts).toEqual([
        expect.objectContaining({
          text: expect.stringContaining('Public docs\n==========='),
        }),
      ]);
      expect(JSON.stringify(result)).not.toContain('processing failed');
      expect(
        await executor.execute(sessionReference, 'web_fetch', input),
      ).toEqual(result);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(root)).toEqual(['a.txt']);
      expect(executor.acknowledge(sessionReference)?.state).toBe(
        'acknowledged',
      );
      expect(() => executor.closeSessionAdmission('session-a')).not.toThrow();
    } finally {
      fetch.mockRestore();
      await executor.close();
    }
  });

  it('blocks web_fetch to Runtime-local addresses before making a request', async () => {
    const executor = ManagedToolExecutor.forWorkspace(
      workspace(),
      'runtime-01',
    );
    const fetch = vi.spyOn(globalThis, 'fetch');
    try {
      const result = await executor.execute(sessionReference, 'web_fetch', {
        url: 'https://169.254.169.254/latest/meta-data',
        prompt: 'Read',
      });
      expect(result.executionStatus).toBe('error');
      expect(JSON.stringify(result)).toContain('blocked address');
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      await executor.close();
    }
  });

  it('lets a session close after its settled call is acknowledged', async () => {
    const executor = ManagedToolExecutor.forWorkspace(
      workspace(),
      'runtime-01',
    );
    const result = await executor.execute(sessionReference, 'read_file', {
      file_path: 'a.txt',
    });
    expect(result.executionStatus).toBe('success');

    expect(executor.acknowledge(sessionReference)?.state).toBe('acknowledged');
    // The acknowledged entry no longer holds the session's work open.
    expect(executor.hasActiveSession('session-a')).toBe(false);
    expect(() => executor.closeSessionAdmission('session-a')).not.toThrow();
  });

  it('reports a drained worker quiescent once its settled call is acknowledged', async () => {
    const executor = ManagedToolExecutor.forWorkspace(
      workspace(),
      'runtime-01',
    );
    const result = await executor.execute(sessionReference, 'read_file', {
      file_path: 'a.txt',
    });
    expect(result.executionStatus).toBe('success');
    executor.sealAdmission(retirementId);

    expect(executor.acknowledge(sessionReference)?.state).toBe('acknowledged');
    expect(executor.getDrainObservation(retirementId)).toEqual({
      state: 'DRAINING',
      workState: 'QUIESCENT',
      pendingStarts: 0,
      pendingInvocations: 0,
      blockers: [],
    });
  });

  it('answers unknown for a reference the Runtime never saw', () => {
    const executor = ManagedToolExecutor.forWorkspace(
      workspace(),
      'runtime-01',
    );
    expect(executor.acknowledge(sessionReference)).toBeNull();
    expect(executor.status(sessionReference)).toBeNull();
  });

  it('injects isolated session, prompt, and tool call env vars into concurrent foreground shell executions', async () => {
    const root = workspace();
    const executor = ManagedToolExecutor.forWorkspace(root, 'runtime-01');
    const script =
      'setTimeout(() => process.stdout.write(JSON.stringify({sessionId:process.env.QWEN_CODE_SESSION_ID,promptId:process.env.QWEN_CODE_PROMPT_ID,toolCallId:process.env.QWEN_CODE_TOOL_CALL_ID})), Number(process.argv[1]))';
    const inputA = {
      command: `"${process.execPath}" -e "${script}" 40`,
    };
    const inputB = {
      command: `"${process.execPath}" -e "${script}" 10`,
    };
    const refA: ManagedToolReference = {
      sessionId: 'session-a',
      promptId: 'turn-alpha',
      callId: 'call-alpha',
      argsDigest: managedToolDigest(inputA),
    };
    const refB: ManagedToolReference = {
      sessionId: 'session-a',
      promptId: 'turn-beta',
      callId: 'call-beta',
      argsDigest: managedToolDigest(inputB),
    };
    try {
      const [resA, resB] = await Promise.all([
        executor.execute(refA, 'run_shell_command', inputA),
        executor.execute(refB, 'run_shell_command', inputB),
      ]);
      expect(resA.executionStatus).toBe('success');
      expect(resB.executionStatus).toBe('success');
      const outputA = JSON.stringify(resA.responseParts);
      const outputB = JSON.stringify(resB.responseParts);
      // Shell subprocesses keep `tools.sessionId` as `QWEN_CODE_SESSION_ID`
      // (for `QWEN_CODE_PROJECT_DIR` lookup) alongside per-call prompt & call IDs.
      expect(outputA).toContain('\\"sessionId\\":\\"runtime-01\\"');
      expect(outputA).toContain('\\"promptId\\":\\"turn-alpha\\"');
      expect(outputA).toContain('\\"toolCallId\\":\\"call-alpha\\"');
      expect(outputB).toContain('\\"sessionId\\":\\"runtime-01\\"');
      expect(outputB).toContain('\\"promptId\\":\\"turn-beta\\"');
      expect(outputB).toContain('\\"toolCallId\\":\\"call-beta\\"');
    } finally {
      await executor.close();
    }
  });

  it('injects reference.promptId and reference.callId into foreground v3 shell executions while preserving tools.sessionId', async () => {
    const root = workspace();
    const script =
      'process.stdout.write(JSON.stringify({sessionId:process.env.QWEN_CODE_SESSION_ID,promptId:process.env.QWEN_CODE_PROMPT_ID,toolCallId:process.env.QWEN_CODE_TOOL_CALL_ID}))';
    const input = { command: `"${process.execPath}" -e "${script}"` };
    const reference: ManagedToolReference = {
      sessionId: 'runtime-session-v3',
      promptId: 'prompt-v3-fg',
      callId: 'call-v3-fg',
      argsDigest: managedToolDigest(input),
    };
    const capture: LocalShellCaptureRequest['capture'] = {
      tenantId: 'tenant-a',
      sessionId: 'logical-session-a',
      // Deliberately distinct from reference.promptId to pin that Worker lanes
      // consistently bind reference.promptId (in production Broker enforces
      // capture.turnId === reference.promptId === ma_turn.prompt_id).
      turnId: 'synthetic-capture-turn-id',
      executionCallId: 'exec-v3-fg',
      bindingGeneration: '1',
      capturePolicy: 'complete_required',
    };
    const stdoutChunks: Buffer[] = [];
    const sink = {
      setStarted: () => {},
      write: async (stream: 'stdout' | 'stderr', chunk: Buffer) => {
        if (stream === 'stdout') stdoutChunks.push(chunk);
      },
      finish: async () => {},
      setProcessResult: () => {},
      setStopRequested: () => {},
      finalize: async (
        executionStatus: ToolResultEnvelope['executionStatus'],
        responseParts: unknown[],
      ): Promise<ToolResultEnvelope> => ({
        executionStatus,
        responseParts,
        capture: {
          captureStatus: 'complete',
          captureReason: null,
          manifest: null,
          previewTruncated: false,
          deliveryStatus: 'committed',
        },
      }),
    };
    const executor = new ManagedToolExecutor(
      async () => createManagedToolSet(root, 'worker-session-key'),
      {
        prepare: async () =>
          ({ identity: {}, sink }) as unknown as Awaited<
            ReturnType<ManagedShellCapturePublisher['prepare']>
          >,
      },
    );
    try {
      const view = await executor.executeV3({
        reference,
        capture,
        toolName: 'run_shell_command',
        input,
      });
      expect(view.state).toBe('settled');
      expect(view.result?.executionStatus).toBe('success');
      expect(JSON.parse(Buffer.concat(stdoutChunks).toString('utf8'))).toEqual({
        sessionId: 'worker-session-key',
        promptId: 'prompt-v3-fg',
        toolCallId: 'call-v3-fg',
      });
    } finally {
      await executor.close();
    }
  });
});

describe.skipIf(process.platform === 'win32')(
  'deliverable artifacts & bounded chunk reads in the Worker',
  () => {
    let workspace: string;
    let outside: string;
    let runtimeDir: string;

    function ref(callId: string, input: unknown): ManagedToolReference {
      return {
        sessionId: 'session-deliv',
        promptId: 'prompt-deliv',
        callId,
        argsDigest: managedToolDigest(input as Record<string, unknown>),
      };
    }

    beforeEach(async () => {
      workspace = await mkdtemp(path.join(tmpdir(), 'qwen-worker-deliv-'));
      outside = await mkdtemp(path.join(tmpdir(), 'qwen-worker-outside-'));
      runtimeDir = await mkdtemp(path.join(tmpdir(), 'qwen-worker-rt-'));
      Storage.setRuntimeBaseDir(runtimeDir);
    });

    afterEach(async () => {
      Storage.setRuntimeBaseDir(undefined);
      await rm(workspace, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
      await rm(runtimeDir, { recursive: true, force: true });
    });

    it('emits bounded artifact metadata on write_file and edit without altering llmContent reminders', async () => {
      const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-deliv');
      try {
        const mdWrite = await exec.execute(
          ref('w-md', {
            file_path: 'reports/summary.md',
            content: '# Summary\n',
          }),
          'write_file',
          { file_path: 'reports/summary.md', content: '# Summary\n' },
        );
        expect(mdWrite.executionStatus).toBe('success');
        expect(mdWrite.artifacts).toEqual([
          expect.objectContaining({
            title: 'summary.md',
            kind: 'file',
            storage: 'workspace',
            workspacePath: 'reports/summary.md',
          }),
        ]);
        expect(mdWrite.artifacts![0]!.updateOnly).toBeUndefined();
        expect(JSON.stringify(mdWrite.responseParts)).not.toContain(
          formatRecordArtifactReminder('reports/summary.md'),
        );

        const mdEdit = await exec.execute(
          ref('e-md', {
            file_path: 'reports/summary.md',
            old_string: '# Summary',
            new_string: '# Updated Summary',
          }),
          'edit',
          {
            file_path: 'reports/summary.md',
            old_string: '# Summary',
            new_string: '# Updated Summary',
          },
        );
        expect(mdEdit.executionStatus).toBe('success');
        expect(mdEdit.artifacts).toEqual([
          expect.objectContaining({
            workspacePath: 'reports/summary.md',
            storage: 'workspace',
          }),
        ]);

        const txtWrite = await exec.execute(
          ref('w-txt', { file_path: 'notes.txt', content: 'plain text\n' }),
          'write_file',
          { file_path: 'notes.txt', content: 'plain text\n' },
        );
        expect(txtWrite.executionStatus).toBe('success');
        expect(txtWrite.artifacts).toEqual([
          expect.objectContaining({
            workspacePath: 'notes.txt',
            storage: 'workspace',
            updateOnly: true,
          }),
        ]);
      } finally {
        await exec.close();
      }
    });

    it('executes record_artifact, scrubs physical host directory, and enforces containment', async () => {
      await writeFile(path.join(workspace, 'report.csv'), 'a,b\n1,2\n');
      await writeFile(path.join(outside, 'secret.csv'), 'x,y\n9,9\n');
      await symlink(
        path.join(outside, 'secret.csv'),
        path.join(workspace, 'escape.csv'),
      );
      const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-deliv');
      try {
        expect(exec.hasTool('record_artifact')).toBe(true);
        const recorded = await exec.execute(
          ref('rec-1', { title: 'Report', workspacePath: 'report.csv' }),
          'record_artifact',
          { title: 'Report', workspacePath: 'report.csv' },
        );
        expect(recorded.executionStatus).toBe('success');
        expect(recorded.artifacts).toEqual([
          expect.objectContaining({
            title: 'report.csv',
            storage: 'workspace',
            workspacePath: 'report.csv',
          }),
        ]);
        expect(JSON.stringify(recorded.responseParts)).not.toContain(workspace);

        const escaped = await exec.execute(
          ref('rec-escape', { title: 'Escape', workspacePath: 'escape.csv' }),
          'record_artifact',
          { title: 'Escape', workspacePath: 'escape.csv' },
        );
        expect(escaped.executionStatus).toBe('error');
        expect(escaped.artifacts).toBeUndefined();

        // Worker result payload clamps metadata entries to the 64-entry Java transport limit.
        const oversizedMeta: Record<string, string> = {};
        for (let i = 0; i < 70; i++) {
          oversizedMeta[`k${i}`] = `v${i}`;
        }
        const boundedMeta = await exec.execute(
          ref('rec-meta', {
            title: 'Bounded Meta',
            workspacePath: 'report.csv',
            metadata: oversizedMeta,
          }),
          'record_artifact',
          {
            title: 'Bounded Meta',
            workspacePath: 'report.csv',
            metadata: oversizedMeta,
          },
        );
        expect(boundedMeta.executionStatus).toBe('success');
        expect(
          Object.keys(boundedMeta.artifacts?.[0]?.metadata ?? {}).length,
        ).toBeLessThanOrEqual(64);
      } finally {
        await exec.close();
      }
    });

    it('streams bounded chunks safely, rejects symlinks, detects mutations and oversized files', async () => {
      const payload = Buffer.from('0123456789abcdefXYZ');
      await mkdir(path.join(workspace, 'sub'), { recursive: true });
      await writeFile(path.join(workspace, 'sub', 'data.bin'), payload);
      await writeFile(path.join(outside, 'secret.bin'), 'secret');
      await symlink(
        path.join(outside, 'secret.bin'),
        path.join(workspace, 'link.bin'),
      );
      const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-deliv');
      try {
        const first = await exec.readDeliverableFileChunk('session-deliv', {
          kind: 'deliverable-file-chunk',
          path: 'sub/data.bin',
          offset: 0,
          maxBytes: 10,
          maxTotalBytes: 1024,
        });
        expect(first.status).toBe('ok');
        if (first.status !== 'ok') throw new Error('expected ok');
        expect(first.eof).toBe(false);
        expect(first.workspacePath).toBe('sub/data.bin');
        expect(first.sizeBytes).toBe(payload.byteLength);

        const second = await exec.readDeliverableFileChunk('session-deliv', {
          kind: 'deliverable-file-chunk',
          path: 'sub/data.bin',
          offset: 10,
          maxBytes: 10,
          maxTotalBytes: 1024,
          expectedFingerprint: first.fingerprint,
        });
        expect(second.status).toBe('ok');
        if (second.status !== 'ok') throw new Error('expected ok');
        expect(second.eof).toBe(true);
        const reassembled = Buffer.concat([
          Buffer.from(first.bytesBase64, 'base64'),
          Buffer.from(second.bytesBase64, 'base64'),
        ]);
        expect(reassembled.equals(payload)).toBe(true);

        const oversized = await exec.readDeliverableFileChunk('session-deliv', {
          kind: 'deliverable-file-chunk',
          path: 'sub/data.bin',
          offset: 0,
          maxBytes: 10,
          maxTotalBytes: 5,
        });
        expect(oversized).toEqual({
          status: 'oversized',
          workspacePath: 'sub/data.bin',
          sizeBytes: payload.byteLength,
        });

        await writeFile(path.join(workspace, 'sub', 'data.bin'), 'changed!');
        const changed = await exec.readDeliverableFileChunk('session-deliv', {
          kind: 'deliverable-file-chunk',
          path: 'sub/data.bin',
          offset: 10,
          maxBytes: 10,
          maxTotalBytes: 1024,
          expectedFingerprint: first.fingerprint,
        });
        expect(changed).toEqual({ status: 'changed' });

        // Same-size rewrite with updated mtime must also trip fingerprint mismatch.
        const sameSizeTarget = path.join(workspace, 'sub', 'same-size.bin');
        await writeFile(sameSizeTarget, 'aaaaaaaaaa');
        const beforeRewrite = await exec.readDeliverableFileChunk(
          'session-deliv',
          {
            kind: 'deliverable-file-chunk',
            path: 'sub/same-size.bin',
            offset: 0,
            maxBytes: 5,
            maxTotalBytes: 1024,
          },
        );
        expect(beforeRewrite.status).toBe('ok');
        if (beforeRewrite.status !== 'ok') throw new Error('expected ok');
        await writeFile(sameSizeTarget, 'bbbbbbbbbb');
        await utimes(
          sameSizeTarget,
          new Date(2_000_000_000_000),
          new Date(2_000_000_000_000),
        );
        expect(
          await exec.readDeliverableFileChunk('session-deliv', {
            kind: 'deliverable-file-chunk',
            path: 'sub/same-size.bin',
            offset: 5,
            maxBytes: 5,
            maxTotalBytes: 1024,
            expectedFingerprint: beforeRewrite.fingerprint,
          }),
        ).toEqual({ status: 'changed' });

        // Case-folded reserved directories (.GIT, .Qwen-Managed-*, .Qwen-Child-Workspaces) are rejected.
        for (const reserved of [
          '.GIT/config',
          '.Qwen-Managed-tmp/secret.txt',
          '.Qwen-Child-Workspaces/child/file.txt',
        ]) {
          expect(
            await exec.readDeliverableFileChunk('session-deliv', {
              kind: 'deliverable-file-chunk',
              path: reserved,
              offset: 0,
              maxBytes: 10,
              maxTotalBytes: 1024,
            }),
          ).toEqual({ status: 'outside_workspace' });
        }

        expect(
          await exec.readDeliverableFileChunk('session-deliv', {
            kind: 'deliverable-file-chunk',
            path: 'link.bin',
            offset: 0,
            maxBytes: 10,
            maxTotalBytes: 1024,
          }),
        ).toEqual({ status: 'outside_workspace' });

        expect(
          await exec.readDeliverableFileChunk('session-deliv', {
            kind: 'deliverable-file-chunk',
            path: '../outside.bin',
            offset: 0,
            maxBytes: 10,
            maxTotalBytes: 1024,
          }),
        ).toEqual({ status: 'outside_workspace' });

        expect(
          await exec.readDeliverableFileChunk('session-deliv', {
            kind: 'deliverable-file-chunk',
            path: 'missing.bin',
            offset: 0,
            maxBytes: 10,
            maxTotalBytes: 1024,
          }),
        ).toEqual({ status: 'not_found' });
      } finally {
        await exec.close();
      }
    });
  },
);
