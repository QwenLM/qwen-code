/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { constants, tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { ManagedDeliveryEntry } from '@qwen-code/qwen-code-core/managed-runtime/managed-delivery-entry.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  MANAGED_TOOL_RESULT_PROTOCOL,
  parseToolResultManifestBytes,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { DurableToolResultResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/resource-tool-result-store.js';
import { HostedChildRunSession } from './hosted-child-run-session.js';
import { HostedMonitorSession } from './hosted-monitor-session.js';
import { HostedShellPublisher } from './hosted-shell-publisher.js';
import {
  MANAGED_SHELL_PUBLISHER_DETACH_ROUTE,
  MANAGED_SHELL_PUBLISHER_ROUTE,
  ManagedShellPublisherRegistry,
} from './managed-shell-publisher.js';
import type { WorkerBackgroundCaptureSink } from './managed-background-delivery.js';
import { MANAGED_OBSERVATION_PULL_ROUTE } from './managed-runtime-route-definitions.js';
import {
  followStagedDeliveries,
  recoverStagedDeliveries,
  type BackgroundDeliveryRecoveryLane,
} from './hosted-background-delivery-recovery.js';
import type { StagedDeliverySource } from './hosted-staged-delivery-reader.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';

/**
 * Phase 3b acceptance (§10) against real background processes: the worker's
 * capture reads actual pipes, so a Harness restart, a quiet exit and a forced
 * stop under backpressure are exercised end to end rather than through
 * synthetic sink writes.
 */

let root: string | undefined;
let session: ManagedSession | undefined;
let worker: Server | undefined;
const publishers: HostedShellPublisher[] = [];
const children: Array<ChildProcessByStdio<null, Readable, Readable>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
  }
  for (const publisher of publishers.splice(0)) await publisher.close();
  if (worker?.listening) {
    worker.closeAllConnections();
    await new Promise<void>((resolve) => worker!.close(() => resolve()));
  }
  await session?.close();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
  session = undefined;
  worker = undefined;
});

function resourceStore(
  baseDir: string,
  sessionId: string,
  reader: { read: (ref: ManagedSessionDurableRef) => Promise<Buffer> },
): DurableToolResultResourceStore {
  return {
    async publish(kind, bytes, resourceId = randomUUID()) {
      const directory = path.join(baseDir, 'resources', sessionId, kind);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(path.join(directory, resourceId), bytes);
      return {
        resourceId,
        kind,
        schemaVersion: 1,
        byteLength: bytes.byteLength,
        digest: createHash('sha256').update(bytes).digest('hex'),
      };
    },
    read: (ref) => reader.read(ref),
  };
}

const EXECUTION = 'execution-bg';

async function rig(options: { external?: boolean } = {}) {
  root = await mkdtemp(path.join(tmpdir(), 'qwen-bg-process-'));
  const key = {
    tenantId: 'tenant-a',
    workspaceId: 'workspace-a',
    sessionId: randomUUID(),
  };
  const local = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey: key,
  });
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: key.sessionId,
    sessionKey: key,
    version: 'test',
    workerId: 'worker-a',
    activationLeaseDurationMs: 60_000,
    create: {
      definitionRef: await local.publish(
        'managed-definition',
        Buffer.from('{}'),
      ),
      rootSnapshotRef: await local.publish('managed-root', Buffer.from('{}')),
      createdBy: 'test',
    },
  });
  await createManagedHarnessHandle(session).ensureRunnable();
  const resources = resourceStore(root, key.sessionId, session.resources);
  const childRuns = new HostedChildRunSession(
    { authority: session.authority, resources },
    key,
  );
  const monitors = new HostedMonitorSession(
    { authority: session.authority, resources },
    key,
  );
  const capture = {
    tenantId: key.tenantId,
    sessionId: key.sessionId,
    turnId: 'turn-a',
    executionCallId: EXECUTION,
    bindingGeneration: '1',
    capturePolicy: 'complete_required' as const,
    background: true,
  };
  const request = {
    reference: {
      sessionId: key.sessionId,
      promptId: 'prompt-a',
      callId: 'worker-call-a',
      argsDigest: `sha256:${'a'.repeat(64)}`,
    },
    capture,
  };
  const newPublisher = () => {
    const publisher = new HostedShellPublisher(
      session!,
      resources,
      async () => {},
      childRuns,
      monitors,
    );
    publishers.push(publisher);
    return publisher;
  };
  const first = newPublisher();
  if (!options.external)
    first.register(
      request as Parameters<HostedShellPublisher['register']>[0],
      'model-call-a',
      'prompt-a',
    );

  const registry = new ManagedShellPublisherRegistry({
    enabled: true,
    workspaceId: key.workspaceId,
  });
  const app = express();
  registry.register(
    app,
    { token: 'runtime-token', leaseId: 'lease-a', epoch: 1 },
    (id) => id === key.sessionId,
  );
  worker = createServer(app);
  await new Promise<void>((resolve) => worker!.listen(0, '127.0.0.1', resolve));
  const workerBase = `http://127.0.0.1:${(worker!.address() as { port: number }).port}`;
  const headers = {
    authorization: 'Bearer runtime-token',
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'x-qwen-managed-lease-id': 'lease-a',
    'x-qwen-managed-lease-epoch': '1',
  };
  const install = async (
    publisher: HostedShellPublisher,
    generation: number,
  ) => {
    const response = await fetch(
      workerBase + MANAGED_SHELL_PUBLISHER_ROUTE.path,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          protocolVersion: 3,
          toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
          sessionId: key.sessionId,
          publisher: await publisher.start(),
          writerGeneration: generation,
        }),
      },
    );
    expect(response.status).toBe(200);
    return (await response.json()) as Record<string, unknown>;
  };
  const detach = async (generation: number) => {
    const response = await fetch(
      workerBase + MANAGED_SHELL_PUBLISHER_DETACH_ROUTE.path,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          protocolVersion: 3,
          toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
          sessionId: key.sessionId,
          writerGeneration: generation,
        }),
      },
    );
    expect(response.status).toBe(200);
  };

  await childRuns.admit({
    shellId: EXECUTION,
    ownerScopeId: key.sessionId,
    executionCallId: EXECUTION,
    args: { command: 'real background shell', is_background: true },
  });
  await childRuns.dispatchStarted(EXECUTION, {
    runtimeBindingId: 'binding-a',
    generation: '1',
  });
  // The start receipt the settle path requires: without it the record stays
  // dispatch_started and a terminal delivery is refused.
  await childRuns.attach(
    EXECUTION,
    { runtimeBindingId: 'binding-a', generation: '1' },
    { pid: 0 },
  );
  if (!options.external) await install(first, 1);
  const prepared = await registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  return {
    key,
    childRuns,
    monitors,
    registry,
    resources,
    request,
    prepared,
    sink: prepared.sink as WorkerBackgroundCaptureSink,
    newPublisher,
    install,
    detach,
    workerBase,
    headers,
  };
}

/** Pipes a real process into the worker sink, honoring its backpressure. */
function driveRealProcess(
  sink: WorkerBackgroundCaptureSink,
  command: string,
): {
  child: ChildProcessByStdio<null, Readable, Readable>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  drained: Promise<void>;
} {
  const child = spawn('bash', ['-c', command], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  sink.setStarted(child.pid ?? 0);
  let chain = Promise.resolve();
  for (const stream of ['stdout', 'stderr'] as const) {
    child[stream].on('data', (chunk: Buffer) => {
      chain = chain.then(() => sink.write(stream, chunk));
    });
    child[stream].on('end', () => {
      chain = chain.then(() => sink.finish(stream, true));
    });
  }
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    // 'close' follows stdio closure; 'exit' can fire while pipe bytes are
    // still queued, so anchoring here keeps exited+drained ordering honest.
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  // drained must survive the immediate destructuring at every call site
  // (`const { exited, drained } = driveRealProcess(...)` reads the property
  // synchronously, before any data/end handler runs). A getter or a bare
  // `chain` snapshot would both freeze at the initial Promise.resolve().
  // exited.then(() => chain) reads chain lazily at resolution time — after
  // 'close', when the write chain is final — so awaiting it waits for the
  // pipe tail even when destructured.
  return {
    child,
    exited,
    drained: exited.then(() => chain),
  };
}

async function waitFor(
  predicate: () => boolean,
  boundMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + boundMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(predicate()).toBe(true);
}

/** Pulls from the worker as the Broker does, and stages what it gets. */
function pullingBroker(r: Awaited<ReturnType<typeof rig>>) {
  let staged: ManagedDeliveryEntry[] = [];
  let pulled = 0;
  const givenUp: string[] = [];
  const acknowledged: number[] = [];
  const source: StagedDeliverySource = {
    async list() {
      const response = await fetch(
        r.workerBase + MANAGED_OBSERVATION_PULL_ROUTE.path,
        {
          method: 'POST',
          headers: r.headers,
          body: JSON.stringify({
            protocolVersion: 3,
            toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
            executionCallId: EXECUTION,
            afterSeq: pulled,
            ackThrough: pulled,
          }),
        },
      );
      const { entries = [] } = (await response.json()) as {
        entries?: Array<
          ManagedDeliveryEntry & {
            resources: Array<{
              ref: ManagedSessionDurableRef;
              bytesBase64: string;
            }>;
          }
        >;
      };
      for (const { resources, ...entry } of entries) {
        for (const { ref, bytesBase64 } of resources)
          await r.resources.publish(
            ref.kind,
            Buffer.from(bytesBase64, 'base64'),
            ref.resourceId,
          );
        staged.push({ ...entry, resources: [] } as ManagedDeliveryEntry);
        pulled = entry.deliverySeq;
      }
      return { entries: [...staged], givenUp };
    },
    async acknowledge(_, throughSeq) {
      acknowledged.push(throughSeq);
      staged = staged.filter((entry) => entry.deliverySeq > throughSeq);
    },
  };
  return { source, givenUp, acknowledged };
}

function exitedWith(exitCode: number | null) {
  return {
    exitCode,
    signal: null,
    rawOutput: Buffer.alloc(0),
    output: '',
    error: null,
    aborted: false,
    pid: 0,
    executionMethod: 'child_process' as const,
  };
}

/** The settled manifest's per-stream declaration: bytes and digest. */
async function streamSummary(
  r: Awaited<ReturnType<typeof rig>>,
  manifestRef: ManagedSessionDurableRef,
): Promise<Array<{ streamId: string; byteLength: number }>> {
  const manifest = parseToolResultManifestBytes(
    await r.resources.read(manifestRef),
  );
  return manifest.contents.map((content) => ({
    streamId: content.streamId,
    byteLength: content.byteLength,
  }));
}
/**
 * Re-attaches a fresh applier the way a reload does (§4.6): hold live pushes,
 * install at the newer generation, then seed the cursor from the watermark the
 * worker reports. Without the seed the first post-acknowledgement entry looks
 * out of order, because the worker already trimmed the acked prefix.
 */
async function reattach(
  r: Awaited<ReturnType<typeof rig>>,
  applier: HostedShellPublisher,
  generation: number,
): Promise<void> {
  applier.restoreBackgroundCapture(
    EXECUTION,
    'child_run',
    r.childRuns.record(EXECUTION)!.outputRef,
  );
  const release = applier.holdDeliveries();
  try {
    const installed = await r.install(applier, generation);
    const observed = (installed['observedRuns'] ?? {}) as Record<
      string,
      number
    >;
    await applier.applyStagedDeliveries([], observed, async () => {});
  } finally {
    release();
  }
}
// POSIX process semantics (SIGSTOP/SIGKILL, process groups) — the Windows
// lane would bail the whole package on the first signal assertion.
describe.skipIf(process.platform === 'win32')('real-process delivery', () => {
  it('a quiet exit while detached settles from the terminal entry on re-attach', async () => {
    const r = await rig();
    await r.detach(1);
    await publishers[0]!.close();

    // No output at all: the only entry the worker can emit is the terminal one.
    const { exited, drained } = driveRealProcess(r.sink, 'exit 0');
    const { code } = await exited;
    await drained;
    expect(r.sink.run.lastApplied).toBe(0);
    r.sink.setProcessResult({
      exitCode: code,
      signal: null,
      rawOutput: Buffer.alloc(0),
      output: '',
      error: null,
      aborted: false,
      pid: 0,
      executionMethod: 'child_process',
    });
    const envelopePromise = r.sink.finalize('success', []);
    await waitFor(() => r.sink.run.isClosedOrTerminal);

    const second = r.newPublisher();
    second.restoreBackgroundCapture(
      EXECUTION,
      'child_run',
      r.childRuns.record(EXECUTION)!.outputRef,
    );
    await r.install(second, 2);
    const envelope = await envelopePromise;
    await r.registry.accept(r.prepared.identity, envelope);
    await waitFor(() => r.childRuns.record(EXECUTION)!.run.state === 'settled');
    expect(r.childRuns.record(EXECUTION)!.exitCode).toBe(0);
    // A quiet exit still leaves a valid, empty manifest chain rather than no
    // Artifact at all.
    const settled = r.childRuns.record(EXECUTION)!;
    expect(settled.outputRef).not.toBeNull();
    const summary = await streamSummary(r, settled.outputRef!);
    expect(summary.every((stream) => stream.byteLength === 0)).toBe(true);
  });
  it('a Harness restart mid-stream keeps one capture and every byte exactly once', async () => {
    const r = await rig();
    const chunks = 48;
    const chunkWidth = 8192;
    const expected = Array.from(
      { length: chunks },
      (_, i) => String(i + 1).padStart(chunkWidth, '0') + '\n',
    ).join('');
    const { exited, drained } = driveRealProcess(
      r.sink,
      `for i in $(seq 1 ${chunks}); do printf '%0${chunkWidth}d\\n' "$i"; sleep 0.01; done`,
    );

    // The first Harness applies a prefix, then dies while the process runs on.
    await waitFor(() => r.sink.run.lastApplied > 0);
    const appliedBeforeRestart = r.sink.run.lastApplied;
    await r.detach(1);
    await publishers[0]!.close();

    const second = r.newPublisher();
    await reattach(r, second, 2);

    const { code } = await exited;
    await drained;
    r.sink.setProcessResult({
      exitCode: code,
      signal: null,
      rawOutput: Buffer.from(expected),
      output: expected,
      error: null,
      aborted: false,
      pid: 0,
      executionMethod: 'child_process',
    });
    const envelope = await r.sink.finalize('success', [{ text: expected }]);
    expect(envelope.executionStatus).toBe('success');
    await r.registry.accept(r.prepared.identity, envelope);
    await waitFor(() => r.childRuns.record(EXECUTION)!.run.state === 'settled');

    const settled = r.childRuns.record(EXECUTION)!;
    expect(settled.exitCode).toBe(0);
    expect(appliedBeforeRestart).toBeGreaterThan(0);
    // Every byte exactly once, in order, through one capture lineage.
    const manifest = parseToolResultManifestBytes(
      await r.resources.read(settled.outputRef!),
    );
    const stdout = manifest.contents.find((c) => c.streamId === 'stdout')!;
    expect(stdout.byteLength).toBe(Buffer.byteLength(expected));
    expect(stdout.digest).toBe(
      createHash('sha256').update(expected).digest('hex'),
    );
    expect(manifest.revision).toBeGreaterThan(1);
  });

  it('drained waits for the pipe tail beyond the 64 KiB buffer before finalize', async () => {
    const r = await rig();
    // One burst larger than the 64 KiB pipe buffer: the child exits only
    // after writing it, but the parent may still hold the tail unread, so
    // `await exited` alone must not be treated as "all bytes handed over".
    const width = 131072;
    const expected = '1'.padStart(width, '0') + '\n';
    const { exited, drained } = driveRealProcess(
      r.sink,
      `printf '%0${width}d\\n' 1`,
    );
    const { code } = await exited;
    await drained;
    r.sink.setProcessResult({
      exitCode: code,
      signal: null,
      rawOutput: Buffer.from(expected),
      output: expected,
      error: null,
      aborted: false,
      pid: 0,
      executionMethod: 'child_process',
    });
    const envelope = await r.sink.finalize('success', [{ text: expected }]);
    expect(envelope.executionStatus).toBe('success');
    await r.registry.accept(r.prepared.identity, envelope);
    await waitFor(() => r.childRuns.record(EXECUTION)!.run.state === 'settled');
    const settled = r.childRuns.record(EXECUTION)!;
    const manifest = parseToolResultManifestBytes(
      await r.resources.read(settled.outputRef!),
    );
    const stdout = manifest.contents.find((c) => c.streamId === 'stdout')!;
    expect(stdout.byteLength).toBe(Buffer.byteLength(expected));
    expect(stdout.digest).toBe(
      createHash('sha256').update(expected).digest('hex'),
    );
  });

  it('drained stays pending until the destructured write chain completes', async () => {
    const r = await rig();
    // Hold sink.write open so the write chain is still pending after the
    // process closes. This pins the drain ordering deterministically: a
    // drained frozen at the initial Promise.resolve() (eager snapshot or a
    // getter read by destructuring) resolves immediately and fails here.
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const realWrite = r.sink.write.bind(r.sink);
    let writeDone = false;
    const writeSpy = vi
      .spyOn(r.sink, 'write')
      .mockImplementation(async (stream, chunk) => {
        await writeGate;
        await realWrite(stream, chunk);
        writeDone = true;
      });
    try {
      const { exited, drained } = driveRealProcess(r.sink, `printf 'tail\\n'`);
      await exited;
      let drainedDone = false;
      void drained.then(() => {
        drainedDone = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(writeDone).toBe(false);
      expect(drainedDone).toBe(false);
      releaseWrite();
      await drained;
      expect(writeDone).toBe(true);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('a forced stop under backpressure still produces its exit proof', async () => {
    const r = await rig();
    await r.detach(1);
    await publishers[0]!.close();

    // An unbounded producer fills the held outbox until the capture's write
    // queue parks on the byte budget — the worker-side equivalent of a
    // process paused on its own output pipes. SIGSTOP freezes the producer
    // so the buffered tail stays bounded, then SIGKILL is the forced stop.
    const line = '0'.repeat(8191) + '1\n';
    const { child, exited } = driveRealProcess(
      r.sink,
      `while :; do printf '%08192d\\n' 1; done`,
    );
    // Wait until the outbox is full and the write queue parks on the budget:
    // the entry count stops growing while the producer is still writing, so
    // more buffered output sits behind the parked revision — the tail the
    // stop must drop. Freezing earlier could land on a segment boundary with
    // nothing left to lose.
    let stable = 0;
    let previous = r.sink.run.pendingCount;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && stable < 2) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      const current = r.sink.run.pendingCount;
      stable = current === previous && current > 0 ? stable + 1 : 0;
      previous = current;
    }
    expect(stable).toBeGreaterThanOrEqual(2);
    child.kill('SIGSTOP');
    await new Promise((resolve) => setTimeout(resolve, 200));
    child.kill('SIGKILL');
    const { signal } = await exited;
    expect(signal).toBe('SIGKILL');

    // The registry's completion order: stop marker, physical evidence, then
    // finish + finalize. None of it may wait on the parked write queue (§4.4:
    // a full outbox must never keep a stopped process from its exit proof).
    r.sink.setStopRequested();
    r.sink.setProcessResult({
      exitCode: null,
      signal: constants.signals.SIGKILL,
      rawOutput: Buffer.alloc(0),
      output: '',
      error: null,
      aborted: false,
      pid: 0,
      executionMethod: 'child_process',
    });
    await r.sink.finish('stdout', true);
    await r.sink.finish('stderr', true);
    const envelope = await r.sink.finalize('error', [], {
      message: 'Background Shell terminated with SIGKILL.',
    });
    expect(r.sink.run.isClosedOrTerminal).toBe(true);
    expect(envelope.capture?.captureStatus).toBe('partial');
    expect(envelope.capture?.captureReason).toBe('cancelled');

    // The exit proof rides the reserved terminal slot; a fresh applier drains
    // the queued prefix and settles the stop without a model turn.
    const second = r.newPublisher();
    await reattach(r, second, 2);
    const receipt = await r.registry.accept(r.prepared.identity, envelope);
    expect(receipt.manifest).not.toBeNull();
    await waitFor(
      () => r.childRuns.record(EXECUTION)!.run.execution === 'settled',
    );
    const settled = r.childRuns.record(EXECUTION)!;
    expect(settled.run.state).toBe('cancelled');
    expect(settled.stopReason).toBe('stop_requested');
    expect(settled.stopRequested).toBe(true);
    // A stop by anyone else carries no exit status (contract rule).
    expect(settled.exitCode).toBeNull();
    expect(settled.exitSignal).toBeNull();

    // The retained prefix is exactly the producer's bytes; the dropped tail
    // is a declared gap, not admitted bytes.
    const manifest = parseToolResultManifestBytes(
      await r.resources.read(settled.outputRef!),
    );
    expect(manifest.executionStatus).toBe('error');
    expect(manifest.signal).toBe('SIGKILL');
    expect(manifest.captureStatus).toBe('partial');
    expect(manifest.captureReason).toBe('cancelled');
    const stdout = manifest.contents.find((c) => c.streamId === 'stdout')!;
    expect(stdout.state).toBe('incomplete');
    expect(stdout.byteLength).toBeGreaterThan(0);
    expect(stdout.missingRanges).toEqual([
      { start: stdout.byteLength, end: null },
    ]);
    const prefix = line
      .repeat(Math.ceil(stdout.byteLength / line.length))
      .slice(0, stdout.byteLength);
    expect(stdout.digest).toBe(
      createHash('sha256').update(prefix).digest('hex'),
    );
  }, 30_000);

  it('a new Harness goes on reading what the Broker pulled from an external Worker (#23129)', async () => {
    const r = await rig({ external: true });
    const broker = pullingBroker(r);
    const { exited, drained } = driveRealProcess(
      r.sink,
      'echo first; while [ ! -e go ]; do sleep 0.05; done; echo second',
    );
    publishers[0]!.followStaged(broker.source);
    await waitFor(() => r.childRuns.record(EXECUTION)!.outputRef !== null);
    await publishers[0]!.close();
    expect(broker.acknowledged.length).toBeGreaterThan(0);

    const digest = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'capabilityDigest', 'get')
      .mockReturnValue('another');
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'resolveCapabilities',
    ).mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'listStagedDeliveries',
    ).mockImplementation(() => broker.source.list());
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'acknowledgeStagedDeliveries',
    ).mockImplementation((_, id, seq) => broker.source.acknowledge(id, seq));
    const lane: BackgroundDeliveryRecoveryLane = {
      resources: r.resources,
      assertWritable: async () => {},
    };
    const recovery = {
      managed: session!,
      lane,
      writerOwner: {
        owner: async () => ({ writerId: 'worker-b', writerGeneration: 2 }),
      },
      brokerOptions: { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      childRuns: r.childRuns,
      monitors: r.monitors,
    };
    // The publisher re-attaches itself to any other Worker.
    expect(await recoverStagedDeliveries(recovery)).toBe(false);
    expect(lane.publisher).toBeUndefined();
    digest.mockReturnValue(MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST);
    expect(await recoverStagedDeliveries(recovery)).toBe(true);
    publishers.push(lane.publisher!);
    await writeFile(path.join(root!, 'go'), '');
    const { code } = await exited;
    await drained;
    r.sink.setProcessResult(exitedWith(code));
    void r.sink.finalize('success', []);
    await waitFor(() => r.childRuns.record(EXECUTION)!.run.state === 'settled');

    const settled = r.childRuns.record(EXECUTION)!;
    expect(settled).toMatchObject({ stopReason: 'exited', exitCode: 0 });
    expect(
      (await streamSummary(r, settled.outputRef!)).find(
        (stream) => stream.streamId === 'stdout',
      )?.byteLength,
    ).toBe('first\nsecond\n'.length);
    expect(await recoverStagedDeliveries(recovery)).toBe(false);
  }, 30_000);

  it('ends a Monitor that was lost with its external Worker', async () => {
    const r = await rig({ external: true });
    const broker = pullingBroker(r);
    const runtime = { runtimeBindingId: 'binding-a', generation: '1' };
    await r.monitors.admit({
      monitorId: 'watch',
      ownerScopeId: r.key.sessionId,
      executionCallId: 'watch',
      args: { command: 'tail -f app.log' },
      maxEvents: 100,
      idleTimeoutMs: 60_000,
      debounceMs: 1_000,
    });
    await r.monitors.dispatchStarted('watch', runtime);
    broker.givenUp.push('watch');
    publishers[0]!.followStaged(broker.source);
    await publishers[0]!.readStaged();
    expect(r.monitors.record('watch')!.stopReason).toBeNull();

    await r.monitors.attach('watch', runtime, { pid: 0 });
    await publishers[0]!.readStaged();
    expect(r.monitors.record('watch')).toMatchObject({
      stopReason: 'watch_failed',
      run: { state: 'failed', execution: 'settled' },
    });
  });

  it('ends a run that was lost with its external Worker, after its output', async () => {
    const r = await rig({ external: true });
    const broker = pullingBroker(r);
    const { drained } = driveRealProcess(r.sink, 'echo first');
    await drained;
    broker.givenUp.push(EXECUTION, 'unknown');
    publishers[0]!.followStaged(broker.source);
    await waitFor(() => r.childRuns.record(EXECUTION)!.stopReason !== null);

    const lost = r.childRuns.record(EXECUTION)!;
    expect(lost).toMatchObject({
      stopReason: 'process_failed',
      run: { state: 'failed', execution: 'settled' },
    });
    expect(lost.outputRef).not.toBeNull();
    // The close of the Session does not ask the Broker when no run is left.
    broker.source.list = vi.fn().mockRejectedValue(new Error('unreachable'));
    await publishers[0]!.readStaged();
    expect(broker.source.list).not.toHaveBeenCalled();
    expect(r.childRuns.record(EXECUTION)).toEqual(lost);
  });

  it('opens while the Broker cannot name the Worker, and reads as soon as it can', async () => {
    const r = await rig({ external: true });
    const refusal = (status: number, code: string) =>
      new HostedWorkspaceBrokerRejection(status, code);
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'capabilityDigest',
      'get',
    ).mockReturnValue(MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST);
    const probe = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'resolveCapabilities')
      .mockRejectedValueOnce(refusal(400, 'runtime_request_invalid'))
      .mockRejectedValueOnce(refusal(503, 'runtime_unavailable'))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValue();
    const list = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'listStagedDeliveries')
      .mockResolvedValue({ entries: [], givenUp: [] });
    const lane: BackgroundDeliveryRecoveryLane = {
      resources: r.resources,
      assertWritable: async () => {},
    };
    const recovery = {
      managed: session!,
      lane,
      writerOwner: {
        owner: async () => ({ writerId: 'worker-b', writerGeneration: 2 }),
      },
      brokerOptions: { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      childRuns: r.childRuns,
      monitors: r.monitors,
    };
    await expect(recoverStagedDeliveries(recovery)).rejects.toMatchObject({
      status: 400,
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(await recoverStagedDeliveries(recovery)).toBeUndefined();
      followStagedDeliveries(recovery);
      publishers.push(lane.publisher!);
      await vi.advanceTimersByTimeAsync(4_900);
      expect(probe).toHaveBeenCalledTimes(3);
      expect(list).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(list).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }

    // A server without the route has nothing to read, and any other failure
    // stops the close, because the last output would be lost.
    list.mockRejectedValue(refusal(404, 'not_found'));
    await lane.publisher!.readStaged();
    list.mockRejectedValue(refusal(503, 'runtime_unavailable'));
    await expect(lane.publisher!.readStaged()).rejects.toMatchObject({
      status: 503,
    });
  });

  it('leaves the output of a run without a start receipt with the Broker', async () => {
    const r = await rig({ external: true });
    const broker = pullingBroker(r);
    const { drained } = driveRealProcess(r.sink, 'echo first');
    await drained;
    const record = vi
      .spyOn(r.childRuns, 'record')
      .mockReturnValue({ startReceiptRef: null } as ReturnType<
        typeof r.childRuns.record
      >);
    publishers[0]!.followStaged(broker.source);
    await publishers[0]!.readStaged();
    expect(broker.acknowledged).toEqual([]);

    record.mockRestore();
    await publishers[0]!.readStaged();
    expect(broker.acknowledged).toHaveLength(1);
    expect(r.childRuns.record(EXECUTION)!.outputRef).not.toBeNull();
  });
});
