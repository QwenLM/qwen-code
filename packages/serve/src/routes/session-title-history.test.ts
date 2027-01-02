/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerSessionTitleHistoryRoutes } from './session-title-history.js';

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';
const SESSION_MISSING = '33333333-3333-4333-8333-333333333333';

async function writePersistedSession(
  runtimeBaseDir: string,
  workspaceCwd: string,
  sessionId: string,
  options?: {
    archived?: boolean;
    firstPrompt?: string;
    customTitle?: { title: string; source: 'auto' | 'manual' };
  },
): Promise<string> {
  let chatsDir = '';
  await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, async () => {
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    chatsDir = service.getChatsDirForArchiveState(
      options?.archived ? 'archived' : 'active',
    );
    await fs.mkdir(chatsDir, { recursive: true });
    const lines = [
      JSON.stringify({
        uuid: 'u-1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-31T12:10:00.000Z',
        type: 'user',
        cwd: workspaceCwd,
        version: '0.35.1',
        message: {
          role: 'user',
          parts: [{ text: options?.firstPrompt ?? 'Initial dogfooding goal' }],
        },
      }),
    ];
    if (options?.customTitle) {
      lines.push(
        JSON.stringify({
          uuid: 't-1',
          parentUuid: 'u-1',
          sessionId,
          timestamp: '2027-01-01T03:39:00.000Z',
          type: 'system',
          subtype: 'custom_title',
          cwd: workspaceCwd,
          version: '0.35.1',
          systemPayload: {
            customTitle: options.customTitle.title,
            titleSource: options.customTitle.source,
          },
        }),
      );
    }
    await fs.writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${lines.join('\n')}\n`,
      'utf8',
    );
  });
  return chatsDir;
}

function makeRuntime(opts: {
  workspaceId: string;
  workspaceCwd: string;
  runtimeBaseDir: string;
  primary: boolean;
  trusted: boolean;
  liveSessionIds?: string[];
}): WorkspaceRuntime {
  const liveSet = new Set(opts.liveSessionIds ?? []);
  const bridge = {
    getSessionSummary: vi.fn((id: string) => {
      if (!liveSet.has(id)) throw new SessionNotFoundError(id);
      return {
        sessionId: id,
        displayName: `Live ${id}`,
        titleSource: 'manual',
        updatedAt: '2027-01-01T04:00:00.000Z',
      };
    }),
    listSessions: vi.fn(() => [...liveSet].map((sessionId) => ({ sessionId }))),
  } as unknown as AcpSessionBridge;

  return {
    workspaceId: opts.workspaceId,
    workspaceCwd: opts.workspaceCwd,
    sessionRuntimeBaseDir: opts.runtimeBaseDir,
    primary: opts.primary,
    trusted: opts.trusted,
    bridge,
    dispose: vi.fn(async () => undefined),
  } as unknown as WorkspaceRuntime;
}

describe('session-title-history routes', () => {
  let tmpRoot: string;
  let wsA: string;
  let wsB: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-title-history-'));
    wsA = path.join(tmpRoot, 'ws-a');
    wsB = path.join(tmpRoot, 'ws-b');
    runtimeBaseDir = path.join(tmpRoot, 'qwen-home');
    await fs.mkdir(wsA, { recursive: true });
    await fs.mkdir(wsB, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  function buildApp(runtimes: WorkspaceRuntime[]) {
    const registry = createWorkspaceRegistry(runtimes);
    const app = express();
    const archiveCoordinator = new SessionArchiveCoordinator();
    registerSessionTitleHistoryRoutes(app, {
      workspaceRegistry: registry,
      archiveCoordinator,
      sendBridgeError,
    });
    return { app, registry };
  }

  it('returns sidecar title history newest-first for active and archived sessions', async () => {
    const activeChats = await writePersistedSession(
      runtimeBaseDir,
      wsA,
      SESSION_A,
    );
    const sidecarPath = sessionTitleSidecarPath(activeChats, SESSION_A);
    writeSessionTitleSidecar(sidecarPath, 'Original prompt', 'prompt', {
      updatedAt: '2026-12-31T12:10:00.000Z',
    });
    writeSessionTitleSidecar(sidecarPath, 'Auto worktree title', 'auto', {
      updatedAt: '2027-01-01T03:39:00.000Z',
    });
    writeSessionTitleSidecar(sidecarPath, 'Dogfooding parent', 'manual', {
      updatedAt: '2027-01-01T04:10:00.000Z',
    });

    const archivedChats = await writePersistedSession(
      runtimeBaseDir,
      wsA,
      SESSION_B,
      {
        archived: true,
        firstPrompt: 'Archived original goal',
        customTitle: { title: 'Archived auto title', source: 'auto' },
      },
    );
    writeSessionTitleSidecar(
      sessionTitleSidecarPath(archivedChats, SESSION_B),
      'Archived auto title',
      'auto',
      { updatedAt: '2027-01-01T03:39:00.000Z' },
    );

    const { app } = buildApp([
      makeRuntime({
        workspaceId: 'ws-a',
        workspaceCwd: wsA,
        runtimeBaseDir,
        primary: true,
        trusted: true,
      }),
    ]);

    const resA = await request(app)
      .get(
        `/workspaces/${encodeURIComponent(wsA)}/session/${SESSION_A}/title/history`,
      )
      .expect(200);
    expect(resA.headers['cache-control']).toBe('no-store');
    expect(resA.body).toEqual({
      sessionId: SESSION_A,
      current: {
        displayName: 'Dogfooding parent',
        source: 'manual',
        updatedAt: '2027-01-01T04:10:00.000Z',
      },
      history: [
        {
          displayName: 'Auto worktree title',
          source: 'auto',
          updatedAt: '2027-01-01T03:39:00.000Z',
        },
        {
          displayName: 'Original prompt',
          source: 'prompt',
          updatedAt: '2026-12-31T12:10:00.000Z',
        },
      ],
    });

    // Legacy archived session without sidecar history reconstructs from JSONL.
    const resB = await request(app)
      .get(`/session/${SESSION_B}/title/history`)
      .expect(200);
    expect(resB.body).toEqual({
      sessionId: SESSION_B,
      current: {
        displayName: 'Archived auto title',
        source: 'auto',
        updatedAt: '2027-01-01T03:39:00.000Z',
      },
      history: [
        {
          displayName: 'Archived original goal',
          source: 'prompt',
          updatedAt: '2026-12-31T12:10:00.000Z',
        },
      ],
    });
  });

  it('rejects unknown query fields, conflicts, and live fallback for explicit archived=false', async () => {
    await writePersistedSession(runtimeBaseDir, wsA, SESSION_A);
    await writePersistedSession(runtimeBaseDir, wsA, SESSION_B, {
      archived: true,
      firstPrompt: 'Archived original goal',
    });
    const conflictId = '44444444-4444-4444-8444-444444444444';
    await writePersistedSession(runtimeBaseDir, wsA, conflictId);
    await writePersistedSession(runtimeBaseDir, wsA, conflictId, {
      archived: true,
    });

    const { app } = buildApp([
      makeRuntime({
        workspaceId: 'ws-a',
        workspaceCwd: wsA,
        runtimeBaseDir,
        primary: true,
        trusted: true,
        // Even if the bridge reports this archived session live, an explicit
        // archived=false request must stay authoritative and return 404.
        liveSessionIds: [SESSION_B],
      }),
    ]);

    const unknown = await request(app)
      .get(`/session/${SESSION_A}/title/history?view=full`)
      .expect(400);
    expect(unknown.body.code).toBe('invalid_request');

    await request(app)
      .get(`/session/${SESSION_A}/title/history?archived=maybe`)
      .expect(400);

    const archivedFalse = await request(app)
      .get(`/session/${SESSION_B}/title/history?archived=false`)
      .expect(404);
    expect(archivedFalse.body).toMatchObject({
      code: 'session_not_found',
      sessionId: SESSION_B,
    });

    await request(app).get(`/session/${conflictId}/title/history`).expect(409);
    await request(app)
      .get(`/session/${conflictId}/title/history?archived=true`)
      .expect(409);
    await request(app)
      .get(`/session/${conflictId}/title/history?archived=false`)
      .expect(409);
  });

  it('keeps workspace-scoped requests strictly inside the resolved runtime and rejects untrusted/missing sessions', async () => {
    await writePersistedSession(runtimeBaseDir, wsA, SESSION_A);
    const { app } = buildApp([
      makeRuntime({
        workspaceId: 'ws-a',
        workspaceCwd: wsA,
        runtimeBaseDir,
        primary: true,
        trusted: true,
      }),
      makeRuntime({
        workspaceId: 'ws-b',
        workspaceCwd: wsB,
        runtimeBaseDir,
        primary: false,
        trusted: true,
      }),
    ]);

    // Session A belongs to wsA; asking wsB must 404 and never fall back to primary.
    const crossWorkspace = await request(app)
      .get(
        `/workspaces/${encodeURIComponent(wsB)}/session/${SESSION_A}/title/history`,
      )
      .expect(404);
    expect(crossWorkspace.body.code).toBe('session_not_found');
    expect(crossWorkspace.body.sessionId).toBe(SESSION_A);

    const missing = await request(app)
      .get(
        `/workspaces/${encodeURIComponent(wsA)}/session/${SESSION_MISSING}/title/history`,
      )
      .expect(404);
    expect(missing.body.code).toBe('session_not_found');
    expect(missing.body.sessionId).toBe(SESSION_MISSING);

    await request(app)
      .get(
        `/workspaces/${encodeURIComponent(wsA)}/session/not-a-uuid/title/history`,
      )
      .expect(400);
  });

  it('rejects an untrusted workspace and mirrors live-owner failure branches', async () => {
    await writePersistedSession(runtimeBaseDir, wsA, SESSION_A);
    const LIVE_ONLY = '55555555-5555-4555-8555-555555555555';
    const rtA = makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      liveSessionIds: [SESSION_A],
    });
    const rtUntrusted = makeRuntime({
      workspaceId: 'ws-b',
      workspaceCwd: wsB,
      runtimeBaseDir,
      primary: false,
      trusted: false,
    });
    const rtB = makeRuntime({
      workspaceId: 'ws-b',
      workspaceCwd: wsB,
      runtimeBaseDir,
      primary: false,
      trusted: true,
    });
    const { app } = buildApp([rtA, rtUntrusted]);

    const untrusted = await request(app)
      .get(
        `/workspaces/${encodeURIComponent(wsB)}/session/${SESSION_A}/title/history`,
      )
      .expect(403);
    expect(untrusted.body.code).toBe('untrusted_workspace');

    const { app: trustedApp, registry: trustedRegistry } = buildApp([rtA, rtB]);
    // Live owner in another workspace returns a workspace conflict.
    const conflict = await request(trustedApp)
      .get(
        `/workspaces/${encodeURIComponent(wsB)}/session/${SESSION_A}/title/history`,
      )
      .expect(409);
    expect(conflict.body.code).toBe('session_workspace_conflict');

    vi.spyOn(trustedRegistry, 'resolveLiveSessionOwner').mockReturnValueOnce({
      kind: 'unavailable',
    });
    const unavailable = await request(trustedApp)
      .get(
        `/workspaces/${encodeURIComponent(wsA)}/session/${SESSION_A}/title/history`,
      )
      .expect(503);
    expect(unavailable.body.code).toBe('workspace_runtime_unavailable');

    vi.spyOn(trustedRegistry, 'resolveLiveSessionOwner').mockReturnValueOnce({
      kind: 'ambiguous',
      runtimes: [rtA, rtB],
    });
    const ambiguous = await request(trustedApp)
      .get(
        `/workspaces/${encodeURIComponent(wsA)}/session/${SESSION_A}/title/history`,
      )
      .expect(500);
    expect(ambiguous.body.code).toBe('ambiguous_session_owner');

    // Live-only session without persisted transcript falls back to bridge summary.
    const liveRuntime = makeRuntime({
      workspaceId: 'ws-live',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      liveSessionIds: [LIVE_ONLY],
    });
    const { app: liveApp } = buildApp([liveRuntime]);
    const live = await request(liveApp)
      .get(`/session/${LIVE_ONLY}/title/history`)
      .expect(200);
    expect(live.body).toEqual({
      sessionId: LIVE_ONLY,
      current: {
        displayName: `Live ${LIVE_ONLY}`,
        source: 'manual',
        updatedAt: '2027-01-01T04:00:00.000Z',
      },
      history: [],
    });
  });
});
