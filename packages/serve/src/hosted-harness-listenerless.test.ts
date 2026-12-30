/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  forceFlushTraces,
  shutdownTelemetry,
} from '@qwen-code/qwen-code-core/telemetry/sdk.js';
import {
  endLLMRequestSpan,
  startLLMRequestSpanWithContext,
} from '@qwen-code/qwen-code-core/telemetry/session-tracing.js';
import { readLocalSessionLlmRecords } from '@qwen-code/qwen-code-core/telemetry/local-session-llm-store.js';
import {
  HOSTED_HARNESS_HEALTH_FORMAT,
  type HostedHarnessHealthRecord,
} from './hosted-harness-health.js';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
// The daemon loads the hosted-harness mount lazily, so its module graph is no
// longer transformed during collection. Preload it here to keep that transform
// out of the per-test budget.
import * as hostedMountModule from './hosted-harness-mount.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const TOKEN = 'listenerless-harness-token';

const servers = new Set<Server>();
const handles = new Set<RunHandle>();
const tempDirs: string[] = [];

afterEach(async () => {
  for (const handle of [...handles]) {
    await handle.close().catch(() => undefined);
  }
  handles.clear();
  await shutdownTelemetry().catch(() => undefined);
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  servers.clear();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Listener-less Hosted Harness pull mode', () => {
  it('starts without binding a TCP port, serves polled requests in-process, updates health file, and drains on close', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-listenerless-'));
    tempDirs.push(dir);
    const runtimeDir = path.join(dir, 'runtime');
    vi.stubEnv('QWEN_RUNTIME_DIR', runtimeDir);
    const healthFile = path.join(dir, 'runtime', 'hosted-harness-health.json');
    const polls: Array<Record<string, unknown>> = [];
    const replies: Array<{
      target: string;
      body: {
        status: number;
        headers: Record<string, string>;
        body: string | null;
      };
    }> = [];
    let sentInstanceCheck = false;
    let bootId = '';

    const controlApp = express();
    controlApp.use(express.json());
    controlApp.post('/internal/managed-harness-work/v1/poll', (req, res) => {
      const body = req.body as Record<string, unknown>;
      polls.push(body);
      if (typeof body['bootId'] === 'string') {
        bootId = body['bootId'];
      }
      if (!sentInstanceCheck && body['capabilities'] !== undefined) {
        sentInstanceCheck = true;
        res.status(200).json({
          claims: [],
          requests: [
            {
              requestId: 'req-instance-1',
              tenantId: 'tenant-1',
              sessionId: 'session-1',
              method: 'GET',
              path: '/internal/hosted-harness/v1/instance',
              headers: {
                'x-qwen-harness-protocol-version': '1',
                'x-qwen-harness-boot-id': bootId,
              },
              body: null,
            },
          ],
        });
        return;
      }
      res.status(200).json({ claims: [], requests: [] });
    });
    controlApp.post(
      '/internal/managed-harness-work/v1/requests/:target',
      (req, res) => {
        replies.push({
          target: req.params.target,
          body: req.body as {
            status: number;
            headers: Record<string, string>;
            body: string | null;
          },
        });
        res.status(204).end();
      },
    );

    const controlServer = createServer(controlApp);
    servers.add(controlServer);
    await new Promise<void>((resolve) =>
      controlServer.listen(0, '127.0.0.1', resolve),
    );
    const controlPort = (controlServer.address() as AddressInfo).port;

    const telemetryDir = path.join(dir, 'telemetry', 'sessions');
    vi.stubEnv(
      'QWEN_MANAGED_HARNESS_WORK_URL',
      `http://127.0.0.1:${controlPort}`,
    );
    vi.stubEnv('QWEN_HOSTED_HARNESS_INSTANCE_ID', 'harness-listenerless-0');
    vi.stubEnv('QWEN_HOSTED_HARNESS_HEALTH_FILE', healthFile);
    vi.stubEnv('QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS', '2000');
    vi.stubEnv('QWEN_MANAGED_LOCAL_TELEMETRY_DIR', telemetryDir);

    const mountedSpy = vi.spyOn(
      hostedMountModule,
      'mountHostedHarnessSubsystem',
    );
    const handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 4170,
        mode: 'http-bridge',
        profile: 'hosted-harness',
        token: TOKEN,
        requireAuth: true,
        serveWebShell: false,
        hostedHarnessCapabilityDigest: DIGEST,
        workspace: dir,
      },
      { installSignalHandlers: false },
    );
    handles.add(handle);
    expect(mountedSpy).toHaveBeenCalledTimes(1);
    mountedSpy.mockRestore();

    const { span } = startLLMRequestSpanWithContext(
      'mock-harness-model',
      'prompt-listenerless-1',
      {
        sessionId: 'sess-listenerless',
        executionId: 'exec-listenerless-1',
        source: 'main',
      },
    );
    endLLMRequestSpan(span, {
      success: true,
      inputTokens: 100,
      outputTokens: 20,
      durationMs: 50,
    });
    await forceFlushTraces(2_000);
    const persisted = await readLocalSessionLlmRecords(
      telemetryDir,
      'sess-listenerless',
    );
    expect(persisted.records).toHaveLength(1);
    expect(persisted.records[0]?.executionId).toBe('exec-listenerless-1');

    expect(handle.server.listening).toBe(false);
    expect(handle.server.address()).toBeNull();
    expect(handle.url).toBe('');

    await vi.waitFor(() => expect(replies).toHaveLength(1), {
      timeout: 10_000,
    });
    expect(replies[0]!.target).toBe('req-instance-1:reply');
    expect(replies[0]!.body.status).toBe(200);
    const snapshot = JSON.parse(
      Buffer.from(replies[0]!.body.body!, 'base64').toString('utf8'),
    ) as { instanceId: string; bootId: string; state: string };
    expect(snapshot).toMatchObject({
      instanceId: 'harness-listenerless-0',
      bootId,
      state: 'ACCEPTING',
    });

    const health = JSON.parse(
      readFileSync(healthFile, 'utf8'),
    ) as HostedHarnessHealthRecord;
    expect(health).toMatchObject({
      format: HOSTED_HARNESS_HEALTH_FORMAT,
      pid: process.pid,
      instanceId: 'harness-listenerless-0',
      bootId,
      state: 'ACCEPTING',
      pollStatus: 'ok',
    });
    expect(health.lastPollAt).toBeTypeOf('number');

    const discoveryDir = path.join(runtimeDir, 'daemon');
    const listenerFiles = existsSync(discoveryDir)
      ? readdirSync(discoveryDir).filter(
          (name) => name.startsWith('daemon-') || name.startsWith('occupancy-'),
        )
      : [];
    expect(listenerFiles).toEqual([]);

    await handle.close();
    handles.delete(handle);
    expect(existsSync(healthFile)).toBe(false);
  });

  it('transitions to QUIESCING during close while an operation is active and finishes once released', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-listenerless-drain-'));
    tempDirs.push(dir);
    const healthFile = path.join(dir, 'runtime', 'hosted-harness-health.json');
    let bootId = '';
    let sentPrepare = false;
    let draining = false;
    const drainPolls: Array<{ freeSlots: unknown; preparationSlots: unknown }> =
      [];
    let sourceRequested!: () => void;
    const sourceArrived = new Promise<void>((resolve) => {
      sourceRequested = resolve;
    });
    let releaseSource!: () => void;
    const sourceHold = new Promise<void>((resolve) => {
      releaseSource = resolve;
    });
    const replies: Array<{ target: string; status: number }> = [];

    const controlApp = express();
    controlApp.use(express.json());
    controlApp.get('/pkg/source.tar.gz', (_req, res) => {
      sourceRequested();
      void sourceHold.then(() => {
        if (!res.headersSent) {
          res.status(502).end('aborted-by-test');
        }
      });
    });
    controlApp.post('/internal/managed-harness-work/v1/poll', (req, res) => {
      const body = req.body as Record<string, unknown>;
      if (typeof body['bootId'] === 'string') {
        bootId = body['bootId'];
      }
      if (draining) {
        drainPolls.push({
          freeSlots: body['freeSlots'],
          preparationSlots: body['preparationSlots'],
        });
      }
      if (
        !sentPrepare &&
        typeof body['preparationSlots'] === 'number' &&
        body['preparationSlots'] > 0
      ) {
        sentPrepare = true;
        const prepBody = Buffer.from(
          JSON.stringify({
            metadata: {
              tenantId: 'tenant-1',
              workspaceId: 'workspace-1',
              actorKey: 'b'.repeat(64),
              input: {
                sourceKind: 'mcp',
                target: { platform: 'linux', arch: 'x64' },
                sourceDigest: 'a'.repeat(64),
                compilerVersion: 1,
              },
            },
            source: {
              byteLength: 10,
              url: `http://127.0.0.1:${controlPort}/pkg/source.tar.gz`,
              sha256: 'a'.repeat(64),
            },
            archive: {
              url: `http://127.0.0.1:${controlPort}/pkg/archive.tar.gz`,
            },
          }),
          'utf8',
        ).toString('base64');
        res.status(200).json({
          claims: [],
          requests: [
            {
              requestId: 'req-prep-1',
              tenantId: 'tenant-1',
              sessionId: null,
              method: 'POST',
              path: '/internal/hosted-harness/v1/managed-packages/linked/prepare',
              headers: {
                'content-type': 'application/json',
                'x-qwen-harness-protocol-version': '1',
                'x-qwen-harness-boot-id': bootId,
              },
              body: prepBody,
            },
          ],
        });
        return;
      }
      res.status(200).json({ claims: [], requests: [] });
    });
    controlApp.post(
      '/internal/managed-harness-work/v1/requests/:target',
      (req, res) => {
        const body = req.body as { status: number };
        replies.push({ target: req.params.target, status: body.status });
        res.status(204).end();
      },
    );

    const controlServer = createServer(controlApp);
    servers.add(controlServer);
    await new Promise<void>((resolve) =>
      controlServer.listen(0, '127.0.0.1', resolve),
    );
    const controlPort = (controlServer.address() as AddressInfo).port;

    vi.stubEnv(
      'QWEN_MANAGED_HARNESS_WORK_URL',
      `http://127.0.0.1:${controlPort}`,
    );
    vi.stubEnv('QWEN_HOSTED_HARNESS_INSTANCE_ID', 'harness-drain-0');
    vi.stubEnv('QWEN_HOSTED_HARNESS_HEALTH_FILE', healthFile);
    vi.stubEnv('QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS', '10000');

    const handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 4170,
        mode: 'http-bridge',
        profile: 'hosted-harness',
        token: TOKEN,
        requireAuth: true,
        serveWebShell: false,
        hostedHarnessCapabilityDigest: DIGEST,
        workspace: dir,
      },
      { installSignalHandlers: false },
    );
    handles.add(handle);

    try {
      await sourceArrived;

      let closeFinished = false;
      draining = true;
      const closing = handle.close().then(() => {
        closeFinished = true;
      });

      await vi.waitFor(
        () => {
          const health = JSON.parse(
            readFileSync(healthFile, 'utf8'),
          ) as HostedHarnessHealthRecord;
          expect(health.state).toBe('QUIESCING');
        },
        { timeout: 5_000 },
      );
      expect(closeFinished).toBe(false);
      for (const poll of drainPolls) {
        expect(poll).toEqual({ freeSlots: 0, preparationSlots: 0 });
      }

      releaseSource();
      await closing;
      handles.delete(handle);

      expect(replies.some((r) => r.target === 'req-prep-1:reply')).toBe(true);
      expect(existsSync(healthFile)).toBe(false);
    } finally {
      releaseSource();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'ignores SIGQUIT with a warning in hosted-harness profile and detaches the listener on close',
    async () => {
      const dir = mkdtempSync(
        path.join(os.tmpdir(), 'qwen-listenerless-quit-'),
      );
      tempDirs.push(dir);
      const healthFile = path.join(
        dir,
        'runtime',
        'hosted-harness-health.json',
      );

      const controlApp = express();
      controlApp.use(express.json());
      controlApp.post('/internal/managed-harness-work/v1/poll', (_req, res) => {
        res.status(200).json({ claims: [], requests: [] });
      });
      const controlServer = createServer(controlApp);
      servers.add(controlServer);
      await new Promise<void>((resolve) =>
        controlServer.listen(0, '127.0.0.1', resolve),
      );
      const controlPort = (controlServer.address() as AddressInfo).port;

      vi.stubEnv(
        'QWEN_MANAGED_HARNESS_WORK_URL',
        `http://127.0.0.1:${controlPort}`,
      );
      vi.stubEnv('QWEN_HOSTED_HARNESS_INSTANCE_ID', 'harness-sigquit-0');
      vi.stubEnv('QWEN_HOSTED_HARNESS_HEALTH_FILE', healthFile);
      const runtimeDir = path.join(dir, 'runtime');
      vi.stubEnv('QWEN_RUNTIME_DIR', runtimeDir);

      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const sigQuitListenersBefore = process.listeners('SIGQUIT').length;

      try {
        const handle = await runQwenServe({
          hostname: '127.0.0.1',
          port: 4170,
          mode: 'http-bridge',
          profile: 'hosted-harness',
          token: TOKEN,
          requireAuth: true,
          serveWebShell: false,
          hostedHarnessCapabilityDigest: DIGEST,
          workspace: dir,
        });
        handles.add(handle);

        expect(process.listeners('SIGQUIT').length).toBe(
          sigQuitListenersBefore + 1,
        );

        process.kill(process.pid, 'SIGQUIT');

        await vi.waitFor(
          () => {
            const stderrText = stderrSpy.mock.calls
              .map(([chunk]) => String(chunk))
              .join('');
            expect(stderrText).toContain('ignoring SIGQUIT in hosted-harness');
            expect(stderrText).toContain('supervised workers restart on exit');
            expect(stderrText).toContain('qwen serve --managed');
            expect(stderrText).not.toContain(
              'send SIGTERM to stop this worker',
            );
          },
          { timeout: 5_000 },
        );

        const health = JSON.parse(
          readFileSync(healthFile, 'utf8'),
        ) as HostedHarnessHealthRecord;
        expect(health.state).toBe('ACCEPTING');

        await handle.close();
        handles.delete(handle);

        const daemonLogPath = path.join(
          runtimeDir,
          'debug',
          'daemon',
          'daemon.log',
        );
        expect(existsSync(daemonLogPath)).toBe(true);
        const daemonLogContent = readFileSync(daemonLogPath, 'utf8');
        expect(daemonLogContent).toContain(
          'ignoring SIGQUIT in hosted-harness',
        );

        expect(process.listeners('SIGQUIT').length).toBe(
          sigQuitListenersBefore,
        );
      } finally {
        stderrSpy.mockRestore();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not install a SIGQUIT listener for the default serve profile',
    async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-default-sigquit-'));
      tempDirs.push(dir);
      const sigQuitListenersBefore = process.listeners('SIGQUIT').length;

      const handle = await runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        profile: 'default',
        token: TOKEN,
        requireAuth: true,
        serveWebShell: false,
        workspace: dir,
      });
      handles.add(handle);

      try {
        expect(process.listeners('SIGQUIT').length).toBe(
          sigQuitListenersBefore,
        );
      } finally {
        await handle.close();
        handles.delete(handle);
      }
    },
  );
});
