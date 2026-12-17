/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  baseOpts,
} from './__tests__/server-test-fixture.js';
import { realpathSync, promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { SessionService, Storage } from '@qwen-code/qwen-code-core';
import * as qwenCore from '@qwen-code/qwen-code-core';
import {
  SessionNotFoundError,
  type BridgeSessionSummary,
} from './acp-session-bridge.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import {
  createVirtualSubagentSessionId,
  VirtualSubagentSessions,
} from './virtual-subagent-sessions.js';
import {
  useSessionRuntime,
  runtimeDir,
  wsDir,
  writeTranscriptSession,
  appendTranscriptSystemRecord,
} from './__tests__/server-session-fixture.js';

describe('createServeApp', () => {
  describe('GET /session/:id/transcript', () => {
    useSessionRuntime('qwen-serve-session-transcript-');

    it('routes inactive active transcript pages through the owning workspace runtime', async () => {
      const sid = '55555555-bbbb-cccc-dddd-abababababab';
      const secondaryDir = path.join(runtimeDir, 'secondary-workspace');
      await fsp.mkdir(secondaryDir, { recursive: true });
      const secondaryWs = realpathSync(secondaryDir);
      await writeTranscriptSession(sid, 'active', secondaryWs);
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary',
          workspaceCwd: wsDir,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'secondary',
          workspaceCwd: secondaryWs,
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        workspaceRegistry: registry,
      });

      const res = await request(app)
        .get(`/session/${sid}/transcript`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      // Resolved to the owning secondary runtime and read daemon-local there;
      // neither bridge's page method is called.
      expect(primaryBridge.sessionTranscriptCalls).toEqual([]);
      expect(secondaryBridge.sessionTranscriptCalls).toEqual([]);
    });

    it('reads persisted transcript and turn index for an explicit standalone session', async () => {
      const sid = '55555555-bbbb-cccc-dddd-abababababac';
      const internalDir = path.join(runtimeDir, 'internal-conversations');
      await fsp.mkdir(internalDir, { recursive: true });
      const internalWs = realpathSync(internalDir);
      await writeTranscriptSession(sid, 'active', internalWs);
      await appendTranscriptSystemRecord(sid, internalWs, 'session_source', {
        sourceType: 'standalone',
      });
      const primaryBridge = fakeBridge();
      const internalBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary',
          workspaceCwd: wsDir,
          primary: true,
          bridge: primaryBridge,
        }),
        {
          ...makeWorkspaceRuntimeForTest({
            workspaceId: 'internal-conversations',
            workspaceCwd: internalWs,
            primary: false,
            bridge: internalBridge,
          }),
          provenance: 'live-conversation',
          removable: false,
        },
      ]);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        workspaceRegistry: registry,
      });

      const transcript = await request(app)
        .get(`/session/${sid}/transcript?direction=backward`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const turnIndex = await request(app)
        .get(`/session/${sid}/turn-index`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(transcript.status).toBe(200);
      expect(turnIndex.status).toBe(200);
      expect(primaryBridge.sessionTranscriptCalls).toEqual([]);
      expect(primaryBridge.sessionTurnIndexCalls).toEqual([]);
      // Transcript and turn index both read daemon-local from the owning
      // internal runtime; neither bridge method is called.
      expect(internalBridge.sessionTranscriptCalls).toEqual([]);
      expect(internalBridge.sessionTurnIndexCalls).toEqual([]);
    });

    it('rejects transcript and turn index for a child of an explicit standalone session', async () => {
      const parentSid = '55555555-bbbb-cccc-dddd-abababababad';
      const childSid = '55555555-bbbb-cccc-dddd-abababababae';
      const internalDir = path.join(runtimeDir, 'internal-conversations');
      await fsp.mkdir(internalDir, { recursive: true });
      const internalWs = realpathSync(internalDir);
      await writeTranscriptSession(parentSid, 'active', internalWs);
      await appendTranscriptSystemRecord(
        parentSid,
        internalWs,
        'session_source',
        { sourceType: 'standalone' },
      );
      await writeTranscriptSession(childSid, 'active', internalWs);
      await appendTranscriptSystemRecord(
        childSid,
        internalWs,
        'parent_session',
        { parentSessionId: parentSid },
      );
      await appendTranscriptSystemRecord(
        childSid,
        internalWs,
        'session_source',
        { sourceType: 'standalone' },
      );
      const primaryBridge = fakeBridge();
      const internalBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary',
          workspaceCwd: wsDir,
          primary: true,
          bridge: primaryBridge,
        }),
        {
          ...makeWorkspaceRuntimeForTest({
            workspaceId: 'internal-conversations',
            workspaceCwd: internalWs,
            primary: false,
            bridge: internalBridge,
          }),
          provenance: 'live-conversation',
          removable: false,
        },
      ]);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        workspaceRegistry: registry,
      });

      const transcript = await request(app)
        .get(`/session/${childSid}/transcript?direction=backward`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const turnIndex = await request(app)
        .get(`/session/${childSid}/turn-index`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(transcript.status).toBe(404);
      expect(turnIndex.status).toBe(404);
      expect(primaryBridge.sessionTranscriptCalls).toEqual([]);
      expect(primaryBridge.sessionTurnIndexCalls).toEqual([]);
      expect(internalBridge.sessionTranscriptCalls).toEqual([]);
      expect(internalBridge.sessionTurnIndexCalls).toEqual([]);
    });

    it.each([
      {
        name: 'an explicit child of a legacy standalone parent',
        parentExplicit: false,
        childExplicit: true,
        parentSid: '55555555-bbbb-cccc-dddd-abababababc2',
        childSid: '55555555-bbbb-cccc-dddd-abababababc3',
      },
      {
        name: 'a legacy child of an explicit standalone parent',
        parentExplicit: true,
        childExplicit: false,
        parentSid: '55555555-bbbb-cccc-dddd-abababababc0',
        childSid: '55555555-bbbb-cccc-dddd-abababababc1',
      },
    ])(
      'rejects transcript and turn index for $name',
      async ({ parentExplicit, childExplicit, parentSid, childSid }) => {
        const internalDir = path.join(runtimeDir, 'internal-conversations');
        await fsp.mkdir(internalDir, { recursive: true });
        const internalWs = realpathSync(internalDir);
        await writeTranscriptSession(parentSid, 'active', internalWs);
        if (parentExplicit) {
          await appendTranscriptSystemRecord(
            parentSid,
            internalWs,
            'session_source',
            { sourceType: 'standalone' },
          );
        }
        await writeTranscriptSession(childSid, 'active', internalWs);
        await appendTranscriptSystemRecord(
          childSid,
          internalWs,
          'parent_session',
          { parentSessionId: parentSid },
        );
        if (childExplicit) {
          await appendTranscriptSystemRecord(
            childSid,
            internalWs,
            'session_source',
            { sourceType: 'standalone' },
          );
        }
        const primaryBridge = fakeBridge();
        const internalBridge = fakeBridge();
        const registry = createWorkspaceRegistry([
          makeWorkspaceRuntimeForTest({
            workspaceId: 'primary',
            workspaceCwd: wsDir,
            primary: true,
            bridge: primaryBridge,
          }),
          {
            ...makeWorkspaceRuntimeForTest({
              workspaceId: 'internal-conversations',
              workspaceCwd: internalWs,
              primary: false,
              bridge: internalBridge,
            }),
            provenance: 'live-conversation',
            removable: false,
          },
        ]);
        const app = createServeApp(
          { ...baseOpts, workspace: wsDir },
          undefined,
          { workspaceRegistry: registry },
        );

        const transcript = await request(app)
          .get(`/session/${childSid}/transcript?direction=backward`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        const turnIndex = await request(app)
          .get(`/session/${childSid}/turn-index`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(transcript.status).toBe(404);
        expect(turnIndex.status).toBe(404);
        expect(primaryBridge.sessionTranscriptCalls).toEqual([]);
        expect(primaryBridge.sessionTurnIndexCalls).toEqual([]);
        expect(internalBridge.sessionTranscriptCalls).toEqual([]);
        expect(internalBridge.sessionTurnIndexCalls).toEqual([]);
      },
    );

    it('reads persisted transcript and turn index for a legacy child of a legacy standalone session', async () => {
      const parentSid = '55555555-bbbb-cccc-dddd-abababababb0';
      const childSid = '55555555-bbbb-cccc-dddd-abababababb1';
      const internalDir = path.join(runtimeDir, 'internal-conversations');
      await fsp.mkdir(internalDir, { recursive: true });
      const internalWs = realpathSync(internalDir);
      await writeTranscriptSession(parentSid, 'active', internalWs);
      await writeTranscriptSession(childSid, 'active', internalWs);
      await appendTranscriptSystemRecord(
        childSid,
        internalWs,
        'parent_session',
        { parentSessionId: parentSid },
      );
      const primaryBridge = fakeBridge();
      const internalBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary',
          workspaceCwd: wsDir,
          primary: true,
          bridge: primaryBridge,
        }),
        {
          ...makeWorkspaceRuntimeForTest({
            workspaceId: 'internal-conversations',
            workspaceCwd: internalWs,
            primary: false,
            bridge: internalBridge,
          }),
          provenance: 'live-conversation',
          removable: false,
        },
      ]);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        workspaceRegistry: registry,
      });

      const transcript = await request(app)
        .get(`/session/${childSid}/transcript?direction=backward`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const turnIndex = await request(app)
        .get(`/session/${childSid}/turn-index`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(transcript.status).toBe(200);
      expect(turnIndex.status).toBe(200);
      expect(primaryBridge.sessionTranscriptCalls).toEqual([]);
      expect(primaryBridge.sessionTurnIndexCalls).toEqual([]);
      expect(internalBridge.sessionTranscriptCalls).toEqual([]);
      expect(internalBridge.sessionTurnIndexCalls).toEqual([]);
    });

    it('skips the internal runtime for a transcript from a non-conversation source', async () => {
      const sid = '55555555-bbbb-cccc-dddd-abababababaf';
      const internalDir = path.join(runtimeDir, 'internal-conversations');
      await fsp.mkdir(internalDir, { recursive: true });
      const internalWs = realpathSync(internalDir);
      await writeTranscriptSession(sid, 'active', internalWs);
      await appendTranscriptSystemRecord(sid, internalWs, 'session_source', {
        sourceType: 'scheduled_task',
        sourceId: 'task-1',
      });
      const primaryBridge = fakeBridge();
      const internalBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary',
          workspaceCwd: wsDir,
          primary: true,
          bridge: primaryBridge,
        }),
        {
          ...makeWorkspaceRuntimeForTest({
            workspaceId: 'internal-conversations',
            workspaceCwd: internalWs,
            primary: false,
            bridge: internalBridge,
          }),
          provenance: 'live-conversation',
          removable: false,
        },
      ]);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        workspaceRegistry: registry,
      });

      const transcript = await request(app)
        .get(`/session/${sid}/transcript?direction=backward`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const turnIndex = await request(app)
        .get(`/session/${sid}/turn-index`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(transcript.status).toBe(404);
      expect(turnIndex.status).toBe(404);
      expect(primaryBridge.sessionTranscriptCalls).toEqual([]);
      expect(primaryBridge.sessionTurnIndexCalls).toEqual([]);
      expect(internalBridge.sessionTranscriptCalls).toEqual([]);
      expect(internalBridge.sessionTurnIndexCalls).toEqual([]);
    });

    it('rejects transcript requests with ambiguous live session ownership', async () => {
      const sid = '55555555-bbbb-cccc-dddd-abcdabcdabcd';
      const secondaryDir = path.join(runtimeDir, 'ambiguous-secondary');
      await fsp.mkdir(secondaryDir, { recursive: true });
      const secondaryWs = realpathSync(secondaryDir);
      const summaryFor = (workspaceCwd: string): BridgeSessionSummary => ({
        sessionId: sid,
        workspaceCwd,
        createdAt: '2026-05-28T12:00:00.000Z',
        clientCount: 0,
        hasActivePrompt: false,
      });
      const primaryBridge = fakeBridge({
        summaryImpl: () => summaryFor(wsDir),
      });
      const secondaryBridge = fakeBridge({
        summaryImpl: () => summaryFor(secondaryWs),
      });
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary',
          workspaceCwd: wsDir,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'secondary',
          workspaceCwd: secondaryWs,
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        workspaceRegistry: registry,
      });

      const res = await request(app)
        .get(`/session/${sid}/transcript`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({
        code: 'ambiguous_session_owner',
        sessionId: sid,
        workspaceIds: ['primary', 'secondary'],
      });
      expect(primaryBridge.sessionTranscriptCalls).toEqual([]);
      expect(secondaryBridge.sessionTranscriptCalls).toEqual([]);
    });

    it.each([
      ['trusted', 'active'],
      ['untrusted', 'active'],
      ['ambiguous', 'active'],
      ['missing', 'active'],
      ['missing', 'transitioning'],
      ['missing', 'blocked'],
      ['trusted', 'transitioning'],
      ['trusted', 'blocked'],
    ] as const)(
      'routes historical workflow detail only to its persisted %s owner with primary %s',
      async (ownership, primaryState) => {
        const parentId = '55555555-bbbb-cccc-dddd-123456789abc';
        const agentId = 'workflow-agent-history';
        const virtualId = createVirtualSubagentSessionId(parentId, agentId);
        const secondaryDir = path.join(
          runtimeDir,
          'workflow-history-secondary',
        );
        await fsp.mkdir(secondaryDir, { recursive: true });
        const secondaryWs = realpathSync(secondaryDir);
        if (ownership !== 'missing')
          await writeTranscriptSession(parentId, 'active', secondaryWs);
        if (ownership === 'ambiguous') await writeTranscriptSession(parentId);
        const primaryBridge = fakeBridge();
        const secondaryBridge = fakeBridge({
          sessionTasksImpl: async () => {
            throw new SessionNotFoundError(parentId);
          },
        });
        const registry = createWorkspaceRegistry([
          makeWorkspaceRuntimeForTest({
            workspaceId: 'primary',
            workspaceCwd: wsDir,
            primary: true,
            bridge: primaryBridge,
          }),
          makeWorkspaceRuntimeForTest({
            workspaceId: 'secondary',
            workspaceCwd: secondaryWs,
            primary: false,
            trusted: ownership !== 'untrusted',
            bridge: secondaryBridge,
          }),
        ]);
        const subagentDir = path.join(
          new Storage(secondaryWs).getProjectDir(),
          'subagents',
          parentId,
        );
        await fsp.mkdir(subagentDir, { recursive: true });
        await fsp.writeFile(
          path.join(subagentDir, `agent-${agentId}.meta.json`),
          JSON.stringify({
            agentId,
            agentType: 'reviewer',
            description: 'Historical workflow',
            parentSessionId: parentId,
            parentAgentId: null,
            createdAt: '2026-05-28T12:00:00.000Z',
            status: 'completed',
            isBackgrounded: false,
          }),
        );
        await fsp.writeFile(
          path.join(subagentDir, `agent-${agentId}.jsonl`),
          JSON.stringify({
            uuid: 'history-1',
            parentUuid: null,
            sessionId: parentId,
            agentId,
            timestamp: '2026-05-28T12:00:00.000Z',
            type: 'user',
            message: {
              role: 'user',
              parts: [{ text: 'Original chat workflow activity' }],
            },
          }) + '\n',
        );
        const app = createServeApp(
          { ...baseOpts, workspace: wsDir },
          undefined,
          { workspaceRegistry: registry },
        );
        if (primaryState !== 'active') {
          registry.beginReplacement(registry.primaryEntry, 'next');
          if (primaryState === 'blocked')
            registry.blockReplacement(registry.primaryEntry, 'build failed');
        }
        const expected =
          ownership === 'trusted'
            ? 200
            : ownership === 'missing'
              ? primaryState === 'active'
                ? 404
                : 503
              : ownership === 'untrusted'
                ? 403
                : 500;
        const resolved = await request(app)
          .get(`/session/${parentId}/subagents/${agentId}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(resolved.status).toBe(expected);
        if (expected === 503) {
          expect(resolved.body.code).toBe('workspace_runtime_unavailable');
          expect(resolved.headers['retry-after']).toBe('1');
        }
        const loaded = await request(app)
          .post(`/session/${virtualId}/load`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({});
        expect(loaded.status).toBe(expected);
        const subscribe = vi
          .spyOn(VirtualSubagentSessions.prototype, 'subscribe')
          .mockImplementation(async (runtime) =>
            (async function* () {
              yield {
                id: 1,
                v: 1,
                type: 'session_update',
                data: { owner: runtime.workspaceId },
              } as BridgeEvent;
            })(),
          );
        try {
          const events = await request(app)
            .get(`/session/${virtualId}/events`)
            .set('Host', `127.0.0.1:${baseOpts.port}`);
          expect(events.status).toBe(expected);
          if (expected === 503) {
            expect(events.body.code).toBe('workspace_runtime_unavailable');
            expect(events.headers['retry-after']).toBe('1');
          }
          if (ownership === 'trusted') {
            expect(events.text).toContain('secondary');
            expect(subscribe.mock.calls[0]?.[0].workspaceCwd).toBe(secondaryWs);
          } else expect(subscribe).not.toHaveBeenCalled();
        } finally {
          subscribe.mockRestore();
        }
        if (ownership === 'trusted') {
          expect(resolved.body.sessionId).toBe(virtualId);
          expect(JSON.stringify(loaded.body)).toContain(
            'Original chat workflow activity',
          );
          expect(loaded.body.workspaceCwd).toBe(secondaryWs);
          for (const suffix of ['context', 'supported-commands']) {
            const stub = await request(app)
              .get(`/session/${virtualId}/${suffix}`)
              .set('Host', `127.0.0.1:${baseOpts.port}`);
            expect(stub.status).toBe(200);
          }
          const heartbeat = await request(app)
            .post(`/session/${virtualId}/heartbeat`)
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({});
          expect(heartbeat.status).toBe(200);
        }
        expect(primaryBridge.loadCalls).toEqual([]);
        expect(secondaryBridge.loadCalls).toEqual([]);
      },
    );

    it('rejects transcript pages owned by an untrusted secondary workspace', async () => {
      const sid = '55555555-bbbb-cccc-dddd-acacacacacac';
      const secondaryDir = path.join(runtimeDir, 'untrusted-secondary');
      await fsp.mkdir(secondaryDir, { recursive: true });
      const secondaryWs = realpathSync(secondaryDir);
      await writeTranscriptSession(sid, 'active', secondaryWs);
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary',
          workspaceCwd: wsDir,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'secondary',
          workspaceCwd: secondaryWs,
          primary: false,
          trusted: false,
          bridge: secondaryBridge,
        }),
      ]);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        workspaceRegistry: registry,
      });

      const res = await request(app)
        .get(`/session/${sid}/transcript`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({
        code: 'untrusted_workspace',
        sessionId: sid,
        workspaceId: 'secondary',
      });
      expect(primaryBridge.sessionTranscriptCalls).toEqual([]);
      expect(secondaryBridge.sessionTranscriptCalls).toEqual([]);
    });

    it('preserves archived transcript errors during multi-workspace fallback', async () => {
      const sid = '55555555-bbbb-cccc-dddd-adadadadadad';
      const secondaryDir = path.join(runtimeDir, 'archived-secondary');
      await fsp.mkdir(secondaryDir, { recursive: true });
      const secondaryWs = realpathSync(secondaryDir);
      await writeTranscriptSession(sid, 'archived', secondaryWs);
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary',
          workspaceCwd: wsDir,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'secondary',
          workspaceCwd: secondaryWs,
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        workspaceRegistry: registry,
      });

      const res = await request(app)
        .get(`/session/${sid}/transcript`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        code: 'session_archived',
        sessionId: sid,
      });
      expect(primaryBridge.sessionTranscriptCalls).toEqual([]);
      expect(secondaryBridge.sessionTranscriptCalls).toEqual([]);
    });

    it('prefers active ordinary sessions without losing internal archive errors', async () => {
      const archivedSid = '55555555-bbbb-cccc-dddd-b0b0b0b0b0b0';
      const conflictedSid = '55555555-bbbb-cccc-dddd-b1b1b1b1b1b1';
      const internalOnlyArchivedSid = '55555555-bbbb-cccc-dddd-b2b2b2b2b2b2';
      const internalOnlyConflictedSid = '55555555-bbbb-cccc-dddd-b3b3b3b3b3b3';
      const internalDir = path.join(runtimeDir, 'internal-conversations');
      await fsp.mkdir(internalDir, { recursive: true });
      const internalWs = realpathSync(internalDir);
      await writeTranscriptSession(archivedSid, 'active', wsDir);
      await writeTranscriptSession(archivedSid, 'archived', internalWs);
      await writeTranscriptSession(conflictedSid, 'active', wsDir);
      await writeTranscriptSession(conflictedSid, 'active', internalWs);
      await writeTranscriptSession(conflictedSid, 'archived', internalWs);
      await writeTranscriptSession(
        internalOnlyArchivedSid,
        'archived',
        internalWs,
      );
      await writeTranscriptSession(
        internalOnlyConflictedSid,
        'active',
        internalWs,
      );
      await writeTranscriptSession(
        internalOnlyConflictedSid,
        'archived',
        internalWs,
      );
      const primaryBridge = fakeBridge({
        sessionTranscriptImpl: async (req) => ({
          v: 1,
          sessionId: req.sessionId,
          events: [],
          hasMore: false,
        }),
      });
      const internalBridge = fakeBridge();
      const internalRuntime: WorkspaceRuntime = {
        ...makeWorkspaceRuntimeForTest({
          workspaceId: 'internal-conversations',
          workspaceCwd: internalWs,
          primary: false,
          bridge: internalBridge,
        }),
        provenance: 'live-conversation',
        removable: false,
      };
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary',
          workspaceCwd: wsDir,
          primary: true,
          bridge: primaryBridge,
        }),
        internalRuntime,
      ]);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        workspaceRegistry: registry,
      });

      const transcript = await request(app)
        .get(`/session/${archivedSid}/transcript`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const exported = await request(app)
        .get(`/session/${conflictedSid}/export?format=json`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const internalOnlyTranscript = await request(app)
        .get(`/session/${internalOnlyArchivedSid}/transcript`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const internalOnlyExport = await request(app)
        .get(`/session/${internalOnlyConflictedSid}/export?format=json`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(transcript.status).toBe(200);
      expect(exported.status).toBe(200);
      expect(exported.text).toContain(conflictedSid);
      expect(internalOnlyTranscript.status).toBe(409);
      expect(internalOnlyTranscript.body.code).toBe('session_archived');
      expect(internalOnlyExport.status).toBe(409);
      expect(internalOnlyExport.body.code).toBe('session_conflict');
      // The active ordinary copy is read daemon-local; no bridge page call.
      expect(primaryBridge.sessionTranscriptCalls).toEqual([]);
      expect(internalBridge.sessionTranscriptCalls).toEqual([]);
    });

    it('prefers structured transcript errors found after generic scan failures', async () => {
      const sid = '55555555-bbbb-cccc-dddd-afafafafafaf';
      const secondaryDir = path.join(runtimeDir, 'archived-after-failure');
      await fsp.mkdir(secondaryDir, { recursive: true });
      const secondaryWs = realpathSync(secondaryDir);
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary',
          workspaceCwd: wsDir,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'secondary',
          workspaceCwd: secondaryWs,
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const locationSpy = vi
        .spyOn(SessionService.prototype, 'getSessionLocation')
        .mockRejectedValueOnce(new Error('EACCES: primary scan failed'))
        .mockResolvedValueOnce('archived');
      try {
        const app = createServeApp(
          { ...baseOpts, workspace: wsDir },
          undefined,
          { workspaceRegistry: registry },
        );

        const res = await request(app)
          .get(`/session/${sid}/transcript`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({
          code: 'session_archived',
          sessionId: sid,
        });
        expect(primaryBridge.sessionTranscriptCalls).toEqual([]);
        expect(secondaryBridge.sessionTranscriptCalls).toEqual([]);
      } finally {
        locationSpy.mockRestore();
      }
    });

    it('sanitizes multi-workspace transcript scan errors in HTTP responses', async () => {
      const sid = '55555555-bbbb-cccc-dddd-aeaeaeaeaeae';
      const secondaryDir = path.join(runtimeDir, 'failing-secondary');
      await fsp.mkdir(secondaryDir, { recursive: true });
      const secondaryWs = realpathSync(secondaryDir);
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary',
          workspaceCwd: wsDir,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'secondary',
          workspaceCwd: secondaryWs,
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const locationSpy = vi
        .spyOn(SessionService.prototype, 'getSessionLocation')
        .mockRejectedValue(
          new Error(`EACCES: permission denied, stat '${secondaryWs}'`),
        );
      try {
        const app = createServeApp(
          { ...baseOpts, workspace: wsDir },
          undefined,
          {
            workspaceRegistry: registry,
          },
        );

        const res = await request(app)
          .get(`/session/${sid}/transcript`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(res.status).toBe(500);
        expect(res.body.error).toContain(
          'Transcript session resolution failed across 2 workspace(s)',
        );
        expect(res.body.error).not.toContain(wsDir);
        expect(res.body.error).not.toContain(secondaryWs);
        expect(res.body.error).not.toContain('EACCES: permission denied');
        expect(primaryBridge.sessionTranscriptCalls).toEqual([]);
        expect(secondaryBridge.sessionTranscriptCalls).toEqual([]);
      } finally {
        locationSpy.mockRestore();
      }
    });

    it('rejects archived sessions before touching the bridge', async () => {
      const sid = '55555555-bbbb-cccc-dddd-bbbbbbbbbbbb';
      const bridge = fakeBridge();
      await writeTranscriptSession(sid, 'archived');
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const res = await request(app)
        .get(`/session/${sid}/transcript`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(409);
      expect(bridge.sessionTranscriptCalls).toHaveLength(0);
    });

    it('returns 404 for missing active sessions before touching the bridge', async () => {
      const sid = '55555555-bbbb-cccc-dddd-bcdbcdbcdbcd';
      const bridge = fakeBridge();
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const res = await request(app)
        .get(`/session/${sid}/transcript`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe(sid);
      expect(bridge.sessionTranscriptCalls).toHaveLength(0);
    });

    it('returns 409 when a cursor page no longer has an active transcript file', async () => {
      const sid = '55555555-bbbb-cccc-dddd-bdbdbdbdbdbd';
      const bridge = fakeBridge();
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const res = await request(app)
        .get(`/session/${sid}/transcript?cursor=stale`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        code: 'transcript_snapshot_unavailable',
        sessionId: sid,
      });
      expect(bridge.sessionTranscriptCalls).toHaveLength(0);
    });

    it.each(['501', '0', 'abc', '-1', '1&limit=2'])(
      'rejects invalid transcript limit query %s before touching the bridge',
      async (limitQuery) => {
        const sid = '55555555-bbbb-cccc-dddd-cccccccccccc';
        const bridge = fakeBridge();
        await writeTranscriptSession(sid);
        const app = createServeApp(
          { ...baseOpts, workspace: wsDir },
          undefined,
          {
            bridge,
            boundWorkspace: wsDir,
          },
        );

        const res = await request(app)
          .get(`/session/${sid}/transcript?limit=${limitQuery}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_transcript_limit');
        expect(bridge.sessionTranscriptCalls).toHaveLength(0);
      },
    );

    it('rejects an invalid transcript direction before touching the bridge', async () => {
      const sid = '55555555-bbbb-cccc-dddd-cdcdcdcdcdcd';
      const bridge = fakeBridge();
      await writeTranscriptSession(sid);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const res = await request(app)
        .get(`/session/${sid}/transcript?direction=forward`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_transcript_cursor');
      expect(bridge.sessionTranscriptCalls).toHaveLength(0);
    });

    it('rejects a transcript cursor combined with direction', async () => {
      const sid = '55555555-bbbb-cccc-dddd-cececececece';
      const bridge = fakeBridge();
      await writeTranscriptSession(sid);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const res = await request(app)
        .get(`/session/${sid}/transcript?cursor=next&direction=backward`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_transcript_cursor');
      expect(bridge.sessionTranscriptCalls).toHaveLength(0);
    });

    it('rejects a transcript record boundary combined with direction', async () => {
      const sid = '55555555-bbbb-cccc-dddd-cfcfcfcfcfcf';
      const bridge = fakeBridge();
      await writeTranscriptSession(sid);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const res = await request(app)
        .get(
          `/session/${sid}/transcript?beforeRecordId=record-1&direction=backward`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_transcript_cursor');
      expect(bridge.sessionTranscriptCalls).toHaveLength(0);
    });

    it('maps child invalid cursor errors to 400', async () => {
      const sid = '55555555-bbbb-cccc-dddd-dddddddddddd';
      const bridge = fakeBridge();
      await writeTranscriptSession(sid);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const res = await request(app)
        .get(`/session/${sid}/transcript?cursor=not-a-cursor`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_transcript_cursor');
      // The daemon-local reader rejects the malformed cursor itself.
      expect(bridge.sessionTranscriptCalls).toEqual([]);
    });

    it('maps frozen snapshot conflicts to 409', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeee';
      const bridge = fakeBridge();
      await writeTranscriptSession(sid);
      const filePath = path.join(
        new Storage(wsDir).getProjectDir(),
        'chats',
        `${sid}.jsonl`,
      );
      const snapshot = (
        await new qwenCore.SessionTranscriptReader(wsDir).readTurnIndexPage(sid)
      ).snapshot;
      const anchorUuid = `${sid}-user-1`;
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const first = await request(app)
        .get(
          `/session/${sid}/transcript?atRecordId=${anchorUuid}&snapshot=${encodeURIComponent(snapshot)}`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(first.status).toBe(200);

      // Equal-size rewrite at an advanced mtime: the frozen snapshot's mtime
      // guard fails the anchored read closed with 409.
      const raw = await fsp.readFile(filePath, 'utf8');
      const rewritten = raw.replace('hello transcript', 'HELLO transcript');
      expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(raw));
      await fsp.writeFile(filePath, rewritten);
      const st = await fsp.stat(filePath);
      await fsp.utimes(filePath, st.atime, new Date(st.mtimeMs + 1000));

      const res = await request(app)
        .get(
          `/session/${sid}/transcript?atRecordId=${anchorUuid}&snapshot=${encodeURIComponent(snapshot)}`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        code: 'transcript_snapshot_unavailable',
        sessionId: sid,
      });
      expect(bridge.sessionTranscriptCalls).toEqual([]);
    });

    it('maps oversized transcript snapshots to 413', async () => {
      const sid = '55555555-bbbb-cccc-dddd-ffffffffffff';
      // A live backward page first flushes through the bridge; a too-large
      // snapshot error from that flush is mapped by the route unchanged.
      const bridge = fakeBridge({
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: wsDir,
          createdAt: '2026-05-28T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: true,
        }),
        flushSessionTranscriptImpl: async () => {
          throw Object.assign(new Error('Transcript snapshot is too large'), {
            data: {
              errorKind: 'transcript_too_large',
              sessionId: sid,
              snapshotSize: 300,
              maxBytes: 200,
            },
          });
        },
      });
      await writeTranscriptSession(sid);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const res = await request(app)
        .get(`/session/${sid}/transcript?direction=backward`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(413);
      expect(res.body).toMatchObject({
        code: 'transcript_too_large',
        sessionId: sid,
        snapshotSize: 300,
        maxBytes: 200,
      });
      expect(bridge.flushSessionTranscriptCalls).toEqual([sid]);
      expect(bridge.sessionTranscriptCalls).toEqual([]);
    });

    it('maps oversized transcript pages to 413', async () => {
      const sid = '55555555-bbbb-cccc-dddd-aaaaaaaaaaaa';
      const bridge = fakeBridge({
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: wsDir,
          createdAt: '2026-05-28T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: true,
        }),
        flushSessionTranscriptImpl: async () => {
          throw Object.assign(new Error('Transcript page is too large'), {
            data: {
              errorKind: 'transcript_page_too_large',
              sessionId: sid,
              pageBytes: 300,
              maxBytes: 200,
            },
          });
        },
      });
      await writeTranscriptSession(sid);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const res = await request(app)
        .get(`/session/${sid}/transcript?direction=backward`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(413);
      expect(res.body).toMatchObject({
        code: 'transcript_page_too_large',
        sessionId: sid,
        pageBytes: 300,
        maxBytes: 200,
      });
      expect(bridge.flushSessionTranscriptCalls).toEqual([sid]);
      expect(bridge.sessionTranscriptCalls).toEqual([]);
    });
  });
});
