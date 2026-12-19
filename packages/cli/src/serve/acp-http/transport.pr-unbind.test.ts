/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  HttpAcpBridge,
  SessionMetadataUpdate,
  SessionPrInfo,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  readSessionPrs,
  upsertSessionPr,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';
import { WorkspaceRememberTaskLane } from '../workspace-remember.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { createRequestedSessionIdAdmission } from '../session-id-admission.js';
import { AcpDispatcher } from './dispatch.js';
import { ConnectionRegistry } from './connection-registry.js';
import type { TransportStream } from './transport-stream.js';

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for ACP frame');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('ACP _qwen/session/update_metadata PR unbind', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('persists PR unbind over ACP, writes {"prs": []} tombstone, and notifies on disk-only removal', async () => {
    const tmpRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-acp-unbind-'),
    );
    const workspaceCwd = path.join(tmpRoot, 'repo');
    const runtimeBaseDir = path.join(tmpRoot, 'runtime');
    await fs.mkdir(workspaceCwd, { recursive: true });
    await fs.mkdir(runtimeBaseDir, { recursive: true });
    cleanups.push(() => fs.rm(tmpRoot, { recursive: true, force: true }));

    const sessionId = '550e8400-e29b-41d4-a716-446655440138';
    let catalogRevision = 1;
    let livePrs: SessionPrInfo[] = [];
    const setSessionPrs = vi.fn(
      (
        _sessionId: string,
        prs: SessionPrInfo[],
        _options?: { forceNotify?: boolean },
      ) => {
        livePrs = prs;
      },
    );
    const bridge = {
      getSessionCatalogVersion: () => ({ revision: catalogRevision }),
      seedSessionPrs: (_id: string, prs: SessionPrInfo[]) => {
        if (livePrs.length === 0) livePrs = prs;
      },
      setSessionPrs,
      updateSessionMetadata: (_id: string, metadata: SessionMetadataUpdate) => {
        if (metadata.unbindPr) {
          const removed = livePrs.find(
            (p) => p.number === metadata.unbindPr!.number,
          );
          const next = livePrs.filter(
            (p) => p.number !== metadata.unbindPr!.number,
          );
          if (removed) {
            livePrs = next;
            catalogRevision += 1;
          }
          return { prs: next, ...(removed ? { unboundPr: removed } : {}) };
        }
        return { prs: livePrs };
      },
      hasSession: (id: string) => id === sessionId,
    } as unknown as HttpAcpBridge;

    const archiveCoordinator = new SessionArchiveCoordinator();
    const registry = new ConnectionRegistry();
    const rememberLane = new WorkspaceRememberTaskLane(bridge);
    const dispatcher = new AcpDispatcher(
      bridge,
      workspaceCwd,
      () => process.env,
      {} as DaemonWorkspaceService,
      rememberLane,
      createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () => [bridge],
        getPersistenceTargets: () => [{ workspaceCwd, runtimeBaseDir }],
      }),
      undefined,
      undefined,
      false,
      registry,
      archiveCoordinator,
      () => true,
      () => undefined,
      undefined,
      runtimeBaseDir,
    );
    cleanups.push(async () => {
      registry.dispose();
      rememberLane.dispose();
    });

    const conn = registry.create(true)!;
    conn.ownSession(sessionId);
    conn.getOrCreateSession(sessionId).clientId = 'client-acp-unbind';
    const frames: Array<Record<string, unknown>> = [];
    conn.attachConnStream({
      kind: 'sse',
      isClosed: false,
      async send(message: unknown): Promise<void> {
        frames.push(message as Record<string, unknown>);
      },
      async sendSerialized(payload: Buffer) {
        frames.push(JSON.parse(payload.toString('utf8')));
        return 'delivered' as const;
      },
      close(): void {},
    } satisfies TransportStream);

    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const sidecarPath = service.getPrSessionPathForArchiveState(
      sessionId,
      'active',
    );
    await upsertSessionPr(sidecarPath, {
      number: 9100,
      url: 'https://github.com/o/r/pull/9100',
      state: 'open',
      source: 'create',
    });
    await upsertSessionPr(sidecarPath, {
      number: 9101,
      url: 'https://github.com/o/r/pull/9101',
      state: 'merged',
      source: 'create',
    });

    await dispatcher.handle(conn, {
      jsonrpc: '2.0',
      id: 1,
      method: '_qwen/session/update_metadata',
      params: {
        sessionId,
        metadata: {
          unbindPr: { number: 9101, url: 'https://github.com/o/r/pull/9101' },
        },
      },
    });
    await waitUntil(() => frames.some((f) => f['id'] === 1));
    expect(
      (
        frames.find((f) => f['id'] === 1)?.['result'] as {
          prs?: SessionPrInfo[];
        }
      )?.prs?.map((p) => p.number),
    ).toEqual([9100]);

    // Simulate an out-of-band disk binding (#9102) absent from livePrs.
    await upsertSessionPr(sidecarPath, {
      number: 9102,
      url: 'https://github.com/o/r/pull/9102',
      state: 'open',
      source: 'create',
    });
    setSessionPrs.mockClear();
    await dispatcher.handle(conn, {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/session/update_metadata',
      params: {
        sessionId,
        metadata: { unbindPr: { number: 9102 } },
      },
    });
    await waitUntil(() => frames.some((f) => f['id'] === 2));
    expect(setSessionPrs).toHaveBeenCalledWith(
      sessionId,
      [expect.objectContaining({ number: 9100 })],
      { forceNotify: true },
    );

    await dispatcher.handle(conn, {
      jsonrpc: '2.0',
      id: 3,
      method: '_qwen/session/update_metadata',
      params: {
        sessionId,
        metadata: { unbindPr: { number: 9100 } },
      },
    });
    await waitUntil(() => frames.some((f) => f['id'] === 3));
    expect(
      frames.find((f) => f['id'] === 3)?.['result'] as {
        prs?: SessionPrInfo[];
        unboundPr?: SessionPrInfo;
      },
    ).toMatchObject({
      prs: [],
      unboundPr: { number: 9100, url: 'https://github.com/o/r/pull/9100' },
    });
    expect(await readSessionPrs(sidecarPath)).toEqual([]);

    // R1-15: corrupt sidecar rejects ACP unbind without dropping live bindings.
    livePrs = [{ number: 9200, url: 'https://github.com/o/r/pull/9200' }];
    await fs.writeFile(sidecarPath, '{corrupt', 'utf8');
    await dispatcher.handle(conn, {
      jsonrpc: '2.0',
      id: 4,
      method: '_qwen/session/update_metadata',
      params: {
        sessionId,
        metadata: { unbindPr: { number: 9200 } },
      },
    });
    await waitUntil(() => frames.some((f) => f['id'] === 4));
    expect(frames.find((f) => f['id'] === 4)?.['error']).toMatchObject({
      data: {
        httpStatus: 400,
        errorKind: 'invalid_metadata',
        field: 'unbindPr',
      },
    });
    expect(livePrs).toEqual([
      { number: 9200, url: 'https://github.com/o/r/pull/9200' },
    ]);
    expect(await fs.readFile(sidecarPath, 'utf8')).toBe('{corrupt');
  });
});
