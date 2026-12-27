/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ShellExecutionService,
  type ShellRawCaptureSink,
} from '../services/shellExecutionService.js';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import { LocalToolResultSegmentStore } from './local-managed-tool-result-store.js';
import { LocalShellResultCapture } from './local-shell-result-capture.js';
import { parseToolResultManifestBytes } from './managed-tool-result.js';
import type { ToolResultSegmentStore } from './managed-tool-result-store.js';
import { detectEncodingFromBuffer } from '../utils/systemEncoding.js';

const sessionKey = {
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
  sessionId: 'session-a',
};

const identity = {
  tenantId: sessionKey.tenantId,
  sessionId: sessionKey.sessionId,
  turnId: 'turn-a',
  executionCallId: 'execution-a',
  callId: 'call-a',
  invocationDigest: 'digest-a',
  bindingGeneration: '1',
  captureId: 'capture-a',
  revision: 1,
};

const roots = new Set<string>();
afterEach(async () => {
  for (const root of roots) await fs.rm(root, { recursive: true, force: true });
  roots.clear();
});

async function createStore() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-shell-o1c-'));
  roots.add(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(runtimeBaseDir, 'chats', 'session-a.jsonl');
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  const lease = await SessionWriterLease.acquire({
    runtimeBaseDir,
    sessionId: sessionKey.sessionId,
    transcriptPath,
  });
  const store = await LocalToolResultSegmentStore.openWritable({
    lease,
    sessionKey,
  });
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey,
  });
  return { root, lease, store, resources };
}

describe('foreground Shell local result capture', () => {
  it('retains 100 MiB or 1 GiB of raw pipe bytes with bounded memory', async () => {
    const { root, lease, store, resources } = await createStore();
    try {
      const count = process.env['O1C_STRESS'] === '1' ? 1024 : 100;
      let inFlight = 0;
      let peakInFlight = 0;
      const observedStore: ToolResultSegmentStore = {
        publish: async (request) => {
          inFlight++;
          peakInFlight = Math.max(peakInFlight, inFlight);
          try {
            if (process.env['O1C_STRESS'] === '1') {
              await new Promise((resolve) => setTimeout(resolve, 2));
            }
            return await store.publish(request);
          } finally {
            inFlight--;
          }
        },
        seal: (request) => store.seal(request),
        prefix: (request) => store.prefix(request),
        readRange: (request) => store.readRange(request),
        close: () => store.close(),
      };
      const capture = new LocalShellResultCapture(
        observedStore,
        resources,
        identity,
      );
      const unit = Buffer.alloc(1024 * 1024, 0x91);
      const expected = createHash('sha256');
      for (let index = 0; index < count; index++) expected.update(unit);
      const initialBuffers = process.memoryUsage().arrayBuffers;
      let peakBuffers = initialBuffers;
      const initialRss = process.memoryUsage().rss;
      let peakRss = initialRss;
      const sample = setInterval(() => {
        const usage = process.memoryUsage();
        peakBuffers = Math.max(peakBuffers, usage.arrayBuffers);
        peakRss = Math.max(peakRss, usage.rss);
      }, 25);
      const source = `
        const { once } = require('node:events');
        (async () => {
          const bytes = Buffer.alloc(1024 * 1024, 0x91);
          for (let index = 0; index < ${count}; index++) {
            if (!process.stdout.write(bytes)) await once(process.stdout, 'drain');
          }
          process.stderr.write(Buffer.from([0, 255, 192, 0, 169]));
        })().catch(() => process.exit(1));
      `;
      const handle = await ShellExecutionService.executeLaunch(
        {
          executable: process.execPath,
          args: ['-e', source],
          cwd: root,
          env: Object.fromEntries(
            Object.entries(process.env).filter(
              (entry): entry is [string, string] => entry[1] !== undefined,
            ),
          ),
        },
        () => {},
        new AbortController().signal,
        false,
        { maxBufferedOutputBytes: 64 * 1024 },
        { rawCapture: capture },
      );
      expect(handle.pid).toBeGreaterThan(0);
      capture.setStarted(handle.pid!);
      let result;
      try {
        result = await handle.result;
      } finally {
        clearInterval(sample);
      }
      capture.setProcessResult(result);
      expect(result.rawOutput.byteLength).toBeLessThanOrEqual(64 * 1024);
      const envelope = await capture.finalize('success', []);
      expect(envelope.capture?.captureStatus).toBe('complete');
      const manifestRef = envelope.capture?.manifest;
      expect(manifestRef).not.toBeNull();
      const manifest = parseToolResultManifestBytes(
        await resources.read(manifestRef!),
      );
      const stdout = manifest.contents.find(
        (item) => item.streamId === 'stdout',
      )!;
      const stderr = manifest.contents.find(
        (item) => item.streamId === 'stderr',
      )!;
      expect(stdout.byteLength).toBe(count * 1024 * 1024);
      expect(stdout.digest).toBe(expected.digest('hex'));
      expect(stderr.byteLength).toBe(5);
      expect(peakInFlight).toBeLessThanOrEqual(2);
      expect(peakBuffers - initialBuffers).toBeLessThan(80 * 1024 * 1024);
      expect(peakRss - initialRss).toBeLessThan(256 * 1024 * 1024);
      expect(
        await store.readRange({
          manifestRef: manifestRef!,
          expectedIdentity: identity,
          streamId: 'stdout',
          offset: stdout.byteLength - 5,
          length: 5,
        }),
      ).toEqual({ status: 'ok', result: Buffer.alloc(5, 0x91) });
      expect(
        await store.readRange({
          manifestRef: manifestRef!,
          expectedIdentity: identity,
          streamId: 'stderr',
          offset: 0,
          length: 5,
        }),
      ).toEqual({
        status: 'ok',
        result: Buffer.from([0, 255, 192, 0, 169]),
      });
    } finally {
      await store.close();
      await lease.release();
    }
  }, 180_000);

  it('does not count slow persistence against the post-exit pipe drain', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-shell-drain-'));
    roots.add(root);
    const finished: Array<[string, boolean]> = [];
    const sink: ShellRawCaptureSink = {
      write: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
      },
      finish: async (streamId, complete) => {
        finished.push([streamId, complete]);
      },
      setStarted: () => {},
      setProcessResult: () => {},
    };
    const handle = await ShellExecutionService.executeLaunch(
      {
        executable: process.execPath,
        args: ['-e', 'process.stdout.write("last bytes")'],
        cwd: root,
        env: {},
      },
      () => {},
      new AbortController().signal,
      false,
      { maxBufferedOutputBytes: 64 * 1024 },
      { rawCapture: sink },
    );
    await handle.result;
    expect(finished).toContainEqual(['stdout', true]);
    expect(finished).toContainEqual(['stderr', true]);
  }, 10_000);

  const runCaptured = async (command: string) => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-shell-inherit-'),
    );
    roots.add(root);
    const finished: Array<[string, boolean]> = [];
    const written: Buffer[] = [];
    const sink: ShellRawCaptureSink = {
      write: async (_streamId, chunk) => {
        written.push(chunk);
      },
      finish: async (streamId, complete) => {
        finished.push([streamId, complete]);
      },
      setStarted: () => {},
      setProcessResult: () => {},
    };
    const handle = await ShellExecutionService.executeLaunch(
      {
        executable: process.execPath,
        args: ['-e', command],
        cwd: root,
        env: {},
      },
      () => {},
      new AbortController().signal,
      false,
      { maxBufferedOutputBytes: 64 * 1024 },
      { rawCapture: sink },
    );
    const result = await handle.result;
    return { finished, result, output: Buffer.concat(written).toString() };
  };
  // Leaves a child that holds stdout, and prints its pid when it is ready.
  const leaveChild = (child: string, detached: boolean) => `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(child)}], {
      detached: ${detached},
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    child.on('message', () => {
      process.stdout.write('pid=' + child.pid + ';', () => process.exit(0));
    });
  `;
  const READY = "process.on('disconnect', () => {}); process.send('ready');";
  const pidOf = (output: string) => Number(/pid=(\d+);/.exec(output)![1]);

  it('marks a pipe tail held outside the process group incomplete', async () => {
    const { finished, result, output } = await runCaptured(
      leaveChild(`${READY} setTimeout(() => {}, 60_000);`, true),
    );
    try {
      expect(finished).toContainEqual(['stdout', false]);
      expect(result.leftoversStopped).toBeUndefined();
      expect(() => process.kill(pidOf(output), 0)).not.toThrow();
    } finally {
      process.kill(pidOf(output), 'SIGKILL');
    }
  }, 10_000);

  it.skipIf(process.platform === 'win32').each([
    ['exits on SIGTERM', "process.once('SIGTERM', () => {", ''],
    ['ignores SIGTERM', "process.on('SIGTERM', () => {", '//'],
  ])(
    'stops a leftover child that %s and completes the capture',
    async (_name, onTerm, keepRunning) => {
      const { finished, result, output } = await runCaptured(
        leaveChild(
          `${onTerm} process.stdout.write('last words');
            ${keepRunning} process.exitCode = 0; clearInterval(timer);
          });
          const timer = setInterval(() => {}, 1000);
          ${READY}
          process.channel.unref();`,
          false,
        ),
      );
      expect(finished).toContainEqual(['stdout', true]);
      expect(finished).toContainEqual(['stderr', true]);
      expect(output).toContain('last words');
      expect(result).toMatchObject({ exitCode: 0, leftoversStopped: true });
      // Pipe EOF can settle handle.result before the OS reaps the killed
      // orphan, and process.kill(pid, 0) still succeeds on a zombie.
      const pid = pidOf(output);
      await vi.waitFor(
        () => {
          expect(() => process.kill(pid, 0)).toThrow();
        },
        { timeout: 2_000, interval: 25 },
      );
    },
    10_000,
  );

  it('can seal accepted bytes when a running process is cancelled', async () => {
    const { root, lease, store, resources } = await createStore();
    try {
      const capture = new LocalShellResultCapture(store, resources, identity);
      const cancellation = new AbortController();
      let firstWrite!: () => void;
      const wrote = new Promise<void>((resolve) => {
        firstWrite = resolve;
      });
      const sink: ShellRawCaptureSink = {
        write: async (streamId, chunk) => {
          await capture.write(streamId, chunk);
          firstWrite();
        },
        finish: (streamId, complete) => capture.finish(streamId, complete),
        setStarted: (pid) => capture.setStarted(pid),
        setProcessResult: (result) => capture.setProcessResult(result),
      };
      const handle = await ShellExecutionService.executeLaunch(
        {
          executable: process.execPath,
          args: [
            '-e',
            'process.stdout.write("prefix"); setInterval(() => {}, 1000)',
          ],
          cwd: root,
          env: {},
        },
        () => {},
        cancellation.signal,
        false,
        { maxBufferedOutputBytes: 64 * 1024 },
        { rawCapture: sink },
      );
      sink.setStarted(handle.pid!);
      await wrote;
      cancellation.abort();
      const result = await handle.result;
      sink.setProcessResult(result);
      expect(result.aborted).toBe(true);
      const envelope = await capture.finalize('cancelled', []);
      expect(envelope.capture?.captureStatus).toBe('complete');
    } finally {
      await store.close();
      await lease.release();
    }
  }, 10_000);

  it('serializes overlapping writes that reach a segment boundary', async () => {
    const { lease, store, resources } = await createStore();
    try {
      const published: string[] = [];
      const observedStore: ToolResultSegmentStore = {
        publish: async (request) => {
          const { streamId, ordinal } = request as {
            streamId: string;
            ordinal: number;
          };
          published.push(`${streamId}#${ordinal}`);
          return store.publish(request);
        },
        seal: (request) => store.seal(request),
        prefix: (request) => store.prefix(request),
        readRange: (request) => store.readRange(request),
        close: () => store.close(),
      };
      const capture = new LocalShellResultCapture(
        observedStore,
        resources,
        identity,
      );
      capture.setStarted(42);
      // Node resumes a paused pipe when the child exits, so a second chunk
      // can arrive while the boundary publication is still in flight.
      const first = Buffer.alloc(1024 * 1024, 0x41);
      const second = Buffer.alloc(9, 0x42);
      await Promise.all([
        capture.write('stdout', first),
        capture.write('stdout', second),
      ]);
      await capture.finish('stdout', true);
      await capture.finish('stderr', true);
      capture.setProcessResult({
        rawOutput: Buffer.alloc(0),
        output: '',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 42,
        executionMethod: 'child_process',
      });
      const envelope = await capture.finalize('success', []);
      expect(published).toEqual(['stdout#0', 'stdout#1']);
      expect(envelope.capture?.captureStatus).toBe('complete');
      const stdout = parseToolResultManifestBytes(
        await resources.read(envelope.capture!.manifest!),
      ).contents.find((item) => item.streamId === 'stdout')!;
      expect(stdout.byteLength).toBe(first.byteLength + second.byteLength);
      expect(stdout.digest).toBe(
        createHash('sha256').update(first).update(second).digest('hex'),
      );
    } finally {
      await store.close();
      await lease.release();
    }
  });

  it('seals a real pipe that ends just past a segment boundary', async () => {
    const { root, lease, store, resources } = await createStore();
    try {
      const capture = new LocalShellResultCapture(store, resources, identity);
      const size = 1024 * 1024 + 64 * 1024;
      const handle = await ShellExecutionService.executeLaunch(
        {
          executable: process.execPath,
          args: ['-e', `process.stdout.write(Buffer.alloc(${size}, 0x61))`],
          cwd: root,
          env: {},
        },
        () => {},
        new AbortController().signal,
        false,
        { maxBufferedOutputBytes: 64 * 1024 },
        { rawCapture: capture },
      );
      capture.setStarted(handle.pid!);
      capture.setProcessResult(await handle.result);
      const envelope = await capture.finalize('success', []);
      expect(envelope.capture?.captureStatus).toBe('complete');
      const stdout = parseToolResultManifestBytes(
        await resources.read(envelope.capture!.manifest!),
      ).contents.find((item) => item.streamId === 'stdout')!;
      expect(stdout.byteLength).toBe(size);
    } finally {
      await store.close();
      await lease.release();
    }
  }, 30_000);

  it('stops publishing after the Session writer lease is lost', async () => {
    const { root, lease, store, resources } = await createStore();
    try {
      const capture = new LocalShellResultCapture(store, resources, identity);
      capture.setStarted(42);
      await capture.write('stdout', Buffer.alloc(1024 * 1024, 0x41));
      await lease.release();
      await capture.write('stdout', Buffer.alloc(1024 * 1024, 0x42));
      await capture.finish('stdout', true);
      await capture.finish('stderr', true);
      capture.setProcessResult({
        rawOutput: Buffer.alloc(0),
        output: '',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 42,
        executionMethod: 'child_process',
      });
      const envelope = await capture.finalize('success', []);
      expect(envelope.capture?.captureStatus).toBe('unavailable');
      expect(envelope.capture?.captureReason).toBe('storage_failed');
      const reader = await LocalToolResultSegmentStore.openReadOnly({
        runtimeBaseDir: path.join(root, 'runtime'),
        sessionKey,
      });
      try {
        expect(
          await reader.prefix({ captureId: 'capture-a', streamId: 'stdout' }),
        ).toMatchObject({
          status: 'ok',
          result: { byteLength: 1024 * 1024 },
        });
      } finally {
        await reader.close();
      }
    } finally {
      await store.close();
      await lease.release();
    }
  });

  it.each([
    'managed_tool_result_digest_mismatch',
    'managed_tool_result_invalid',
  ] as const)(
    'keeps a successful physical outcome when segment storage refuses %s',
    async (code) => {
      const { store, lease, resources } = await createStore();
      try {
        const capture = new LocalShellResultCapture(
          {
            publish: async () => ({
              status: 'refused',
              code,
            }),
            seal: (request) => store.seal(request),
            prefix: (request) => store.prefix(request),
            readRange: (request) => store.readRange(request),
            close: () => store.close(),
          },
          resources,
          identity,
        );
        capture.setStarted(42);
        await capture.write('stdout', Buffer.alloc(1024 * 1024, 0x41));
        await capture.finish('stdout', true);
        await capture.finish('stderr', true);
        capture.setProcessResult({
          rawOutput: Buffer.alloc(0),
          output: '',
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 42,
          executionMethod: 'child_process',
        });
        const envelope = await capture.finalize('success', []);
        expect(envelope.executionStatus).toBe('success');
        expect(envelope.capture).toMatchObject({
          captureStatus: 'unavailable',
          captureReason: 'storage_failed',
        });
      } finally {
        await store.close();
        await lease.release();
      }
    },
  );

  it('settles UTF-32LE stdout/stderr previews without crashing and keeps raw bytes exact across consecutive runs', async () => {
    const { root, lease, store, resources } = await createStore();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const utf32Bytes = Buffer.from([
        0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00, 0x42, 0x00, 0x00, 0x00,
        0x43, 0x00, 0x00, 0x00,
      ]);
      expect(detectEncodingFromBuffer(utf32Bytes)).toBe('utf-32le');

      // Run 1: large UTF-8 stdout followed by UTF-32LE stderr once stdout drains
      // past the binary sniff window, exercising decodePreviewTail on both tails.
      const expectedStdout = Buffer.concat([
        Buffer.from('HEAD\n'),
        Buffer.alloc(128 * 1024, 0x78),
        utf32Bytes,
      ]);
      const expectedStderr = utf32Bytes;
      const firstCapture = new LocalShellResultCapture(
        store,
        resources,
        identity,
      );
      const firstHandle = await ShellExecutionService.executeLaunch(
        {
          executable: process.execPath,
          args: [
            '-e',
            `const utf32 = Buffer.from([0xff,0xfe,0x00,0x00,0x41,0x00,0x00,0x00,0x42,0x00,0x00,0x00,0x43,0x00,0x00,0x00]);
             const stdout = Buffer.concat([Buffer.from('HEAD\\n'), Buffer.alloc(128 * 1024, 0x78), utf32]);
             process.stdout.write(stdout, () => {
               process.stderr.write(utf32);
             });`,
          ],
          cwd: root,
          env: {},
        },
        () => {},
        new AbortController().signal,
        false,
        { maxBufferedOutputBytes: 64 * 1024 },
        { rawCapture: firstCapture },
      );
      firstCapture.setStarted(firstHandle.pid!);
      const firstResult = await firstHandle.result;
      firstCapture.setProcessResult(firstResult);
      const firstEnvelope = await firstCapture.finalize('success', []);

      expect(firstResult.exitCode).toBe(0);
      expect(firstResult.error).toBeNull();
      expect(firstResult.output).toContain('HEAD');
      expect(firstResult.output).toContain('[Recent stderr]');
      expect(firstEnvelope.capture?.captureStatus).toBe('complete');

      const manifest = parseToolResultManifestBytes(
        await resources.read(firstEnvelope.capture!.manifest!),
      );
      const stdoutDesc = manifest.contents.find(
        (item) => item.streamId === 'stdout',
      )!;
      const stderrDesc = manifest.contents.find(
        (item) => item.streamId === 'stderr',
      )!;
      expect(stdoutDesc.byteLength).toBe(expectedStdout.byteLength);
      expect(stdoutDesc.digest).toBe(
        createHash('sha256').update(expectedStdout).digest('hex'),
      );
      expect(stderrDesc.byteLength).toBe(expectedStderr.byteLength);
      expect(stderrDesc.digest).toBe(
        createHash('sha256').update(expectedStderr).digest('hex'),
      );

      // Run 2: exact synthetic UTF-32LE-only stdout fixture.
      const utf32OnlyCapture = new LocalShellResultCapture(store, resources, {
        ...identity,
        captureId: 'capture-utf32-only',
        executionCallId: 'execution-utf32-only',
        callId: 'call-utf32-only',
      });
      const utf32OnlyHandle = await ShellExecutionService.executeLaunch(
        {
          executable: process.execPath,
          args: [
            '-e',
            'process.stdout.write(Buffer.from([0xff,0xfe,0x00,0x00,0x41,0x00,0x00,0x00,0x42,0x00,0x00,0x00,0x43,0x00,0x00,0x00]));',
          ],
          cwd: root,
          env: {},
        },
        () => {},
        new AbortController().signal,
        false,
        { maxBufferedOutputBytes: 64 * 1024 },
        { rawCapture: utf32OnlyCapture },
      );
      utf32OnlyCapture.setStarted(utf32OnlyHandle.pid!);
      const utf32OnlyResult = await utf32OnlyHandle.result;
      utf32OnlyCapture.setProcessResult(utf32OnlyResult);
      const utf32OnlyEnvelope = await utf32OnlyCapture.finalize('success', []);
      expect(utf32OnlyResult.exitCode).toBe(0);
      expect(utf32OnlyResult.error).toBeNull();
      expect(utf32OnlyEnvelope.capture?.captureStatus).toBe('complete');
      const utf32OnlyManifest = parseToolResultManifestBytes(
        await resources.read(utf32OnlyEnvelope.capture!.manifest!),
      );
      const utf32OnlyStdout = utf32OnlyManifest.contents.find(
        (item) => item.streamId === 'stdout',
      )!;
      expect(utf32OnlyStdout.byteLength).toBe(utf32Bytes.byteLength);
      expect(utf32OnlyStdout.digest).toBe(
        createHash('sha256').update(utf32Bytes).digest('hex'),
      );

      // Run 3: verify a subsequent foreground command still runs cleanly.
      const secondCapture = new LocalShellResultCapture(store, resources, {
        ...identity,
        captureId: 'capture-b',
        executionCallId: 'execution-b',
        callId: 'call-b',
      });
      const secondHandle = await ShellExecutionService.executeLaunch(
        {
          executable: process.execPath,
          args: ['-e', "process.stdout.write('still-alive\\n')"],
          cwd: root,
          env: {},
        },
        () => {},
        new AbortController().signal,
        false,
        { maxBufferedOutputBytes: 64 * 1024 },
        { rawCapture: secondCapture },
      );
      secondCapture.setStarted(secondHandle.pid!);
      const secondResult = await secondHandle.result;
      secondCapture.setProcessResult(secondResult);
      const secondEnvelope = await secondCapture.finalize('success', []);
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).toEqual([]);
      expect(secondResult.exitCode).toBe(0);
      expect(secondResult.output).toBe('still-alive');
      expect(secondEnvelope.capture?.captureStatus).toBe('complete');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await store.close();
      await lease.release();
    }
  });
});
