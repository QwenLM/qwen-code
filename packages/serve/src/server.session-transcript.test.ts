/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  expectFixtureIntervalsReleased,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  baseOpts,
} from './__tests__/server-test-fixture.js';
import { promises as fsp, realpathSync } from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import * as toolCallsReader from './session-tool-calls.js';
import * as qwenCore from '@qwen-code/qwen-code-core';
import { Storage, SessionService } from '@qwen-code/qwen-code-core';
import {
  getSessionTranscriptIndexCacheStatsForTest,
  resetSessionTranscriptIndexCacheForTest,
  setSessionTranscriptIndexBuildCompleteHookForTest,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { createWorkspaceRegistry } from './workspace-registry.js';
import type { WorkspaceRuntime } from './workspace-registry.js';
import {
  useSessionRuntime,
  wsDir,
  writeTranscriptSession,
  runtimeDir,
  appendTranscriptSystemRecord,
} from './__tests__/server-session-fixture.js';
import { SessionNotFoundError } from './acp-session-bridge.js';
import type { BridgeSessionSummary } from './acp-session-bridge.js';
import {
  createVirtualSubagentSessionId,
  VirtualSubagentSessions,
} from './virtual-subagent-sessions.js';

describe('createServeApp', () => {
  describe('GET /session/:id/transcript', () => {
    useSessionRuntime('qwen-serve-session-transcript-');

    it('returns a paged transcript and does not expose EventBus cursors', async () => {
      expectFixtureIntervalsReleased();
      const sid = '55555555-bbbb-cccc-dddd-aaaaaaaaaaaa';
      // The default route reads daemon-local (no ACP child), so the page is
      // replayed from the persisted file and the bridge page method is never
      // called for a non-live session.
      const bridge = fakeBridge();
      await writeTranscriptSession(sid);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const res = await request(app)
        .get(`/session/${sid}/transcript?limit=2&direction=backward`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toMatchObject({
        v: 1,
        sessionId: sid,
        hasMore: false,
      });
      expect(res.body).not.toHaveProperty('lastEventId');
      expect(res.body.events[0]).not.toHaveProperty('id');
      expect(res.body.events[0].data).toMatchObject({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'hello transcript' },
      });
      expect(bridge.flushSessionTranscriptCalls).toEqual([]);
      expect(bridge.sessionTranscriptCalls).toEqual([]);
      expect(bridge.loadCalls).toHaveLength(0);
      expect(bridge.resumeCalls).toHaveLength(0);
    });

    it('reuses the daemon-side index across reads without an ACP child', async () => {
      const sid = '55555555-bbbb-cccc-dddd-cccccccccccc';
      resetSessionTranscriptIndexCacheForTest();
      let builds = 0;
      setSessionTranscriptIndexBuildCompleteHookForTest(() => {
        builds++;
      });
      try {
        // No session is registered with the bridge: the ACP child is absent
        // (as after a session switch, idle TTL, or daemon restart). The
        // default route must still serve from the daemon-side index cache.
        const bridge = fakeBridge();
        await writeTranscriptSession(sid);
        const app = createServeApp(
          { ...baseOpts, workspace: wsDir },
          undefined,
          { bridge, boundWorkspace: wsDir },
        );

        const first = await request(app)
          .get(`/session/${sid}/transcript?limit=1`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        const second = await request(app)
          .get(`/session/${sid}/transcript?limit=1`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        // One daemon-side index build, reused on the second read; the bridge
        // page method is never called, so the read survives child exit.
        expect(builds).toBe(1);
        expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
        expect(bridge.sessionTranscriptCalls).toEqual([]);
      } finally {
        setSessionTranscriptIndexBuildCompleteHookForTest(undefined);
        resetSessionTranscriptIndexCacheForTest();
      }
    });

    it('reads tool calls only from the qualified persisted workspace without attaching ACP', async () => {
      const sid = '55555555-bbbb-cccc-dddd-aaaaaaaaaaa1';
      const secondaryCwd = path.join(wsDir, 'secondary-tools');
      await fsp.mkdir(secondaryCwd);
      await writeTranscriptSession(
        sid,
        'active',
        wsDir,
        'primary private text',
      );
      await writeTranscriptSession(
        sid,
        'active',
        secondaryCwd,
        'selected workspace prompt',
      );
      const primary = fakeBridge();
      const secondary = fakeBridge();
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge: primary,
        boundWorkspace: wsDir,
        workspaceRegistry: createWorkspaceRegistry([
          makeWorkspaceRuntimeForTest({
            workspaceId: 'primary-tools',
            workspaceCwd: wsDir,
            primary: true,
            bridge: primary,
          }),
          makeWorkspaceRuntimeForTest({
            workspaceId: 'secondary-tools',
            workspaceCwd: secondaryCwd,
            primary: false,
            bridge: secondary,
          }),
        ]),
      });
      const response = await request(app)
        .get(
          `/workspaces/secondary-tools/session/${sid}/tool-calls?turnId=${sid}-user-1`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(response.status).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toMatchObject({
        v: 1,
        sessionId: sid,
        turnId: `${sid}-user-1`,
        events: expect.any(Array),
      });
      expect(JSON.stringify(response.body)).toContain(
        'selected workspace prompt',
      );
      expect(JSON.stringify(response.body)).not.toContain(
        'primary private text',
      );
      expect(response.body).not.toHaveProperty('nextCursor');
      expect(response.body).not.toHaveProperty('hasMore');
      const replayFailure = vi
        .spyOn(toolCallsReader, 'readSessionToolCalls')
        .mockRejectedValueOnce(
          new toolCallsReader.SessionToolCallsReplayError(),
        );
      try {
        const failed = await request(app)
          .get(
            `/workspaces/secondary-tools/session/${sid}/tool-calls?turnId=${sid}-user-1`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(failed.status).toBe(500);
        expect(failed.body.code).toBe('tool_calls_replay_incomplete');
      } finally {
        replayFailure.mockRestore();
      }

      for (const bridge of [primary, secondary]) {
        expect(bridge.loadCalls).toHaveLength(0);
        expect(bridge.resumeCalls).toHaveLength(0);
        expect(bridge.sessionTranscriptCalls).toHaveLength(0);
        expect(bridge.flushSessionTranscriptCalls).toHaveLength(0);
      }
      const unknown = await request(app)
        .get(
          `/workspaces/unknown-tools/session/${sid}/tool-calls?turnId=${sid}-user-1`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(unknown.status).not.toBe(200);
      expect(JSON.stringify(unknown.body)).not.toContain(
        'primary private text',
      );
    });

    it('flushes an already loaded session before freezing the tool calls snapshot', async () => {
      const sid = '55555555-bbbb-cccc-dddd-aaaaaaaaaaa4';
      await writeTranscriptSession(sid);
      const bridge = fakeBridge({
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: wsDir,
          createdAt: '2026-05-28T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          pendingInteractionCount: 0,
          hasTurnError: false,
        }),
        flushSessionTranscriptImpl: async () => {
          const base = {
            sessionId: sid,
            cwd: wsDir,
            version: '1.0.0',
            timestamp: '2026-05-28T12:00:01.000Z',
          };
          await fsp.appendFile(
            path.join(
              new Storage(wsDir).getProjectDir(),
              'chats',
              `${sid}.jsonl`,
            ),
            [
              {
                ...base,
                uuid: 'flushed-call',
                parentUuid: `${sid}-user-1`,
                type: 'assistant',
                message: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        id: 'flushed',
                        name: 'read_file',
                        args: { file_path: '/flushed' },
                      },
                    },
                  ],
                },
              },
              {
                ...base,
                uuid: 'flushed-result',
                parentUuid: 'flushed-call',
                type: 'tool_result',
                message: {
                  role: 'user',
                  parts: [
                    {
                      functionResponse: {
                        id: 'flushed',
                        name: 'read_file',
                        response: { output: 'flushed output' },
                      },
                    },
                  ],
                },
                toolCallResult: {
                  callId: 'flushed',
                  responseParts: [],
                  resultDisplay: 'flushed output',
                },
              },
            ]
              .map((record) => JSON.stringify(record))
              .join('\n') + '\n',
          );
        },
      });
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
        workspaceRegistry: createWorkspaceRegistry([
          makeWorkspaceRuntimeForTest({
            workspaceId: 'flushed-tools',
            workspaceCwd: wsDir,
            primary: true,
            bridge,
          }),
        ]),
      });
      const response = await request(app)
        .get(
          `/workspaces/flushed-tools/session/${sid}/tool-calls?turnId=${sid}-user-1`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(response.status).toBe(200);
      expect(JSON.stringify(response.body)).toContain('flushed output');
      expect(bridge.flushSessionTranscriptCalls).toEqual([sid]);
      expect(bridge.loadCalls).toHaveLength(0);
      expect(bridge.resumeCalls).toHaveLength(0);
    });

    it('requires a persisted turn anchor for tool calls and rejects archived sessions', async () => {
      const sid = '55555555-bbbb-cccc-dddd-aaaaaaaaaaa2';
      const archivedSid = '55555555-bbbb-cccc-dddd-aaaaaaaaaaa3';
      await writeTranscriptSession(sid);
      await writeTranscriptSession(archivedSid, 'archived');
      const bridge = fakeBridge();
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
        workspaceRegistry: createWorkspaceRegistry([
          makeWorkspaceRuntimeForTest({
            workspaceId: 'tools',
            workspaceCwd: wsDir,
            primary: true,
            bridge,
          }),
        ]),
      });
      for (const suffix of [
        '',
        '?turnId=',
        '?turnId=a&turnId=b',
        '?turnId=missing',
      ]) {
        const response = await request(app)
          .get(`/workspaces/tools/session/${sid}/tool-calls${suffix}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(response.status).toBe(400);
        expect(response.body.code).toBe('invalid_turn_anchor');
      }
      const archived = await request(app)
        .get(
          `/workspaces/tools/session/${archivedSid}/tool-calls?turnId=${archivedSid}-user-1`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(archived.status).toBe(409);
      expect(archived.body.code).toBe('session_archived');
      expect(bridge.loadCalls).toHaveLength(0);
    });

    it('flushes only the first backward page of a live workspace transcript', async () => {
      const sid = '55555555-bbbb-cccc-dddd-aaaaaaaaaaab';
      const { appendUser, chatsFile } = await writeThreeMessageTranscript(sid);
      const bridge = fakeBridge({
        flushSessionTranscriptImpl: async () => {
          // Only the flush makes this turn visible to the backward read.
          const { mtimeMs } = await fsp.stat(chatsFile);
          await appendUser(4, `${sid}-user-3`, 'flushed message');
          // Make the change visible to the warmed index on coarse filesystems.
          const updated = new Date(mtimeMs + 2000);
          await fsp.utimes(chatsFile, updated, updated);
        },
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: wsDir,
          createdAt: '2026-05-28T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        }),
      });
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: wsDir,
          primary: true,
          bridge,
        }),
      ]);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
        workspaceRegistry: registry,
      });

      const transcriptPath = `/workspaces/primary-id/session/${sid}/transcript`;
      const forward = await request(app)
        .get(transcriptPath)
        .query({ limit: 1 })
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(forward.status).toBe(200);
      expect(forward.body.events[0].data.content.text).toBe('hello transcript');
      expect(forward.body.nextCursor).toEqual(expect.any(String));
      expect(bridge.flushSessionTranscriptCalls).toEqual([]);

      const continuation = await request(app)
        .get(transcriptPath)
        .query({ limit: 1, cursor: forward.body.nextCursor })
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(continuation.status).toBe(200);
      expect(continuation.body.events[0].data.content.text).toBe(
        'second message',
      );
      expect(bridge.flushSessionTranscriptCalls).toEqual([]);

      const backward = await request(app)
        .get(transcriptPath)
        .query({ limit: 1, direction: 'backward' })
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(backward.status).toBe(200);
      expect(backward.body.events[0].data.content.text).toBe('flushed message');
      expect(bridge.flushSessionTranscriptCalls).toEqual([sid]);
      expect(bridge.sessionTranscriptCalls).toEqual([]);
    });

    it('returns sparse turn-index pages through the owning runtime', async () => {
      const sid = '55555555-bbbb-cccc-dddd-aaaaaaaaaaae';
      const bridge = fakeBridge();
      await writeTranscriptSession(sid);
      const chatsFile = path.join(
        new Storage(wsDir).getProjectDir(),
        'chats',
        `${sid}.jsonl`,
      );
      const appendUser = async (n: number, parent: string, text: string) => {
        await fsp.appendFile(
          chatsFile,
          JSON.stringify({
            uuid: `${sid}-user-${n}`,
            parentUuid: parent,
            sessionId: sid,
            timestamp: `2026-05-28T12:00:0${n}.000Z`,
            type: 'user',
            message: { role: 'user', parts: [{ text }] },
            cwd: wsDir,
            version: '1.0.0',
          }) + '\n',
        );
      };
      await appendUser(2, `${sid}-user-1`, 'second turn');
      await appendUser(3, `${sid}-user-2`, 'third turn');
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const missingSnapshot = await request(app)
        .get(`/session/${sid}/turn-index?start=0`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(missingSnapshot.status).toBe(400);
      expect(missingSnapshot.body.code).toBe('invalid_transcript_cursor');
      expect(bridge.sessionTurnIndexCalls).toEqual([]);

      const res = await request(app)
        .get(`/session/${sid}/turn-index?limit=2`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      // Daemon-local read mints a real persisted-key snapshot and forwards
      // limit (3 turns on disk, 2 returned).
      expect(typeof res.body.snapshot).toBe('string');
      expect(res.body.totalTurns).toBe(3);
      expect(res.body.turns).toHaveLength(2);
      expect(res.body.turns[0].label).toBe('second turn');
      expect(res.body.turns[1].label).toBe('third turn');
      expect(bridge.sessionTurnIndexCalls).toEqual([]);

      const outOfRange = await request(app)
        .get(
          `/session/${sid}/turn-index?snapshot=${encodeURIComponent(res.body.snapshot)}&start=4`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(outOfRange.status).toBe(400);
      expect(outOfRange.body.code).toBe('invalid_transcript_cursor');
      expect(bridge.loadCalls).toHaveLength(0);
    });

    it('reuses the daemon-side index for turn-index without an ACP child', async () => {
      const sid = '55555555-bbbb-cccc-dddd-fffffffffff1';
      resetSessionTranscriptIndexCacheForTest();
      let builds = 0;
      setSessionTranscriptIndexBuildCompleteHookForTest(() => {
        builds++;
      });
      try {
        const bridge = fakeBridge();
        await writeTranscriptSession(sid);
        const app = createServeApp(
          { ...baseOpts, workspace: wsDir },
          undefined,
          { bridge, boundWorkspace: wsDir },
        );
        const first = await request(app)
          .get(`/session/${sid}/turn-index`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        const second = await request(app)
          .get(`/session/${sid}/turn-index`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(builds).toBe(1);
        expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
        expect(bridge.sessionTurnIndexCalls).toEqual([]);
        // Cold session (getSessionSummary throws SessionNotFoundError): the
        // live-flush barrier stays gated behind liveness and never calls flush.
        expect(bridge.flushSessionTranscriptCalls).toEqual([]);
      } finally {
        setSessionTranscriptIndexBuildCompleteHookForTest(undefined);
        resetSessionTranscriptIndexCacheForTest();
      }
    });

    async function writeThreeMessageTranscript(sid: string) {
      await writeTranscriptSession(sid);
      const chatsFile = path.join(
        new Storage(wsDir).getProjectDir(),
        'chats',
        `${sid}.jsonl`,
      );
      const appendUser = async (n: number, parent: string, text: string) => {
        await fsp.appendFile(
          chatsFile,
          JSON.stringify({
            uuid: `${sid}-user-${n}`,
            parentUuid: parent,
            sessionId: sid,
            timestamp: `2026-05-28T12:00:0${n}.000Z`,
            type: 'user',
            message: { role: 'user', parts: [{ text }] },
            cwd: wsDir,
            version: '1.0.0',
          }) + '\n',
        );
      };
      await appendUser(2, `${sid}-user-1`, 'second message');
      await appendUser(3, `${sid}-user-2`, 'third message');
      return { appendUser, chatsFile };
    }

    it('round-trips a singular-route cursor, propagates hasOlder, and crosses the turn-index snapshot key', async () => {
      const sid = '55555555-bbbb-cccc-dddd-fffffffffff3';
      const bridge = fakeBridge();
      await writeThreeMessageTranscript(sid);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const textOf = (page: {
        events: Array<{ data?: Record<string, unknown> }>;
      }) => {
        const u = (page.events[0]?.data?.['update'] ?? page.events[0]?.data) as
          | Record<string, unknown>
          | undefined;
        return (u?.['content'] as { text?: string } | undefined)?.text;
      };

      const page1 = await request(app)
        .get(`/session/${sid}/transcript?limit=1&direction=backward`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(page1.status).toBe(200);
      expect(textOf(page1.body)).toBe('third message');
      expect(page1.body.hasMore).toBe(true);
      expect(typeof page1.body.nextCursor).toBe('string');

      // Cursor round-trip: the next page continues from the frozen cursor.
      const page2 = await request(app)
        .get(
          `/session/${sid}/transcript?limit=1&cursor=${encodeURIComponent(page1.body.nextCursor)}`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(page2.status).toBe(200);
      expect(textOf(page2.body)).toBe('second message');
      expect(bridge.sessionTranscriptCalls).toEqual([]);

      // Cross-route snapshot-key contract: the turn-index ROUTE mints a
      // snapshot the transcript ROUTE consumes for an anchored read.
      const ti = await request(app)
        .get(`/session/${sid}/turn-index`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(ti.status).toBe(200);
      const anchored = await request(app)
        .get(
          `/session/${sid}/transcript?atRecordId=${sid}-user-2&snapshot=${encodeURIComponent(ti.body.snapshot)}`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(anchored.status).toBe(200);
      expect(anchored.body.targetRecordId).toBe(`${sid}-user-2`);
      // hasOlder propagates on the anchored read (user-1 precedes user-2).
      expect(anchored.body.hasOlder).toBe(true);
      expect(bridge.sessionTurnIndexCalls).toEqual([]);
    });

    it('flushes the live recorder before a snapshot-less turn-index page', async () => {
      const sid = '55555555-bbbb-cccc-dddd-fffffffffff2';
      const chatsFile = path.join(
        new Storage(wsDir).getProjectDir(),
        'chats',
        `${sid}.jsonl`,
      );
      // A live session whose recorder drains a just-accepted turn on flush:
      // the snapshot-less turn-index page must include it (R11-1 barrier).
      const bridge = fakeBridge({
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: wsDir,
          createdAt: '2026-05-28T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        }),
        flushSessionTranscriptImpl: async (sessionId) => {
          await fsp.appendFile(
            chatsFile,
            JSON.stringify({
              uuid: `${sessionId}-user-2`,
              parentUuid: `${sessionId}-user-1`,
              sessionId,
              timestamp: '2026-05-28T12:00:02.000Z',
              type: 'user',
              message: { role: 'user', parts: [{ text: 'second turn' }] },
              cwd: wsDir,
              version: '1.0.0',
            }) + '\n',
          );
        },
      });
      await writeTranscriptSession(sid);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const res = await request(app)
        .get(`/session/${sid}/turn-index`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.totalTurns).toBe(2);
      expect(bridge.flushSessionTranscriptCalls).toEqual([sid]);
    });

    it('pins the daemon-local replay tool-metadata fallback (accepted trade)', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeef';
      const bridge = fakeBridge();
      await writeTranscriptSession(sid);
      const chatsFile = path.join(
        new Storage(wsDir).getProjectDir(),
        'chats',
        `${sid}.jsonl`,
      );
      const append = async (rec: Record<string, unknown>) => {
        await fsp.appendFile(
          chatsFile,
          JSON.stringify({
            sessionId: sid,
            cwd: wsDir,
            version: '1.0.0',
            timestamp: '2026-05-28T12:00:02.000Z',
            ...rec,
          }) + '\n',
        );
      };
      await append({
        uuid: `${sid}-a1`,
        parentUuid: `${sid}-user-1`,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'read_file',
                args: { absolute_path: '/tmp/file.txt' },
              },
            },
          ],
        },
      });
      await append({
        uuid: `${sid}-r1`,
        parentUuid: `${sid}-a1`,
        type: 'tool_result',
        toolCallResult: {
          callId: 'call-1',
          name: 'read_file',
          status: 'success',
        },
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'read_file',
                response: { output: 'file contents' },
              },
            },
          ],
        },
      });
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const res = await request(app)
        .get(`/session/${sid}/transcript?direction=backward`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      const events = res.body.events as Array<{
        data?: Record<string, unknown>;
      }>;
      const toolEvent = events.find((e) => {
        const u = (e.data?.['update'] ?? e.data) as
          | Record<string, unknown>
          | undefined;
        return (
          u?.['sessionUpdate'] === 'tool_call' && u?.['toolCallId'] === 'call-1'
        );
      });
      if (!toolEvent) {
        throw new Error('no tool_call for call-1: ' + JSON.stringify(events));
      }
      const update = (toolEvent.data?.['update'] ?? toolEvent.data) as Record<
        string,
        unknown
      >;
      // Daemon-local replay passes no Config, so resolveToolMetadata falls
      // back to the persisted name, kind 'other', empty locations. This is
      // the accepted trade documented in the design doc (the workspace route
      // has always fallen back the same way).
      expect(update['title']).toBe('read_file');
      expect(update['kind']).toBe('other');
      expect(update['locations']).toEqual([]);
    });

    it('throws page-too-large from daemon-local serialization (413 source)', async () => {
      // The default route's 413 arises daemon-side when the serialized replay
      // page exceeds the response budget (no bridge involved). Pin that throw
      // with a small budget override; error-response maps the class to 413.
      const { serializeWorkspaceTranscriptResponseForTesting } = await import(
        './routes/session.js'
      );
      const { SessionTranscriptPageTooLargeError } = await import(
        '@qwen-code/qwen-code-core/services/session-transcript-reader.js'
      );
      const sid = '55555555-bbbb-cccc-dddd-fffffffffff4';
      const oversized = {
        v: 1,
        sessionId: sid,
        events: [{ data: { text: 'x'.repeat(200) } }],
      };
      expect(() =>
        serializeWorkspaceTranscriptResponseForTesting(oversized, sid, 100),
      ).toThrow(SessionTranscriptPageTooLargeError);
    });

    it('forwards snapshot-bound turn anchors and response metadata', async () => {
      const sid = '55555555-bbbb-cccc-dddd-aaaaaaaaaaaf';
      const bridge = fakeBridge();
      await writeTranscriptSession(sid);
      // A real turn-index snapshot signed with the persisted per-workspace
      // key the daemon-local reader also uses.
      const snapshot = (
        await new qwenCore.SessionTranscriptReader(wsDir).readTurnIndexPage(sid)
      ).snapshot;
      const anchorUuid = `${sid}-user-1`;
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const conflictingCursor = await request(app)
        .get(
          `/session/${sid}/transcript?cursor=cursor-1&atRecordId=record-1&snapshot=snapshot-1`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(conflictingCursor.status).toBe(400);
      expect(conflictingCursor.body.code).toBe('invalid_transcript_cursor');

      const snapshotWithoutAnchor = await request(app)
        .get(`/session/${sid}/transcript?snapshot=snapshot-1`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(snapshotWithoutAnchor.status).toBe(400);
      expect(snapshotWithoutAnchor.body.code).toBe('invalid_transcript_cursor');
      expect(bridge.sessionTranscriptCalls).toEqual([]);

      const res = await request(app)
        .get(
          `/session/${sid}/transcript?atRecordId=${anchorUuid}&snapshot=${encodeURIComponent(snapshot)}`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        targetRecordId: anchorUuid,
      });
      expect(bridge.sessionTranscriptCalls).toEqual([]);
    });

    it('reads and exports the active copy of an exact persisted conflict', async () => {
      const sid = '55555555-bbbb-cccc-dddd-aaaaaaaaaaac';
      await writeTranscriptSession(sid);
      await writeTranscriptSession(sid, 'archived');
      // Give the archived copy distinct text so the response body proves the
      // active copy was read rather than the archived one.
      const archivedFile = path.join(
        new Storage(wsDir).getProjectDir(),
        'chats',
        'archive',
        `${sid}.jsonl`,
      );
      const archivedRaw = await fsp.readFile(archivedFile, 'utf8');
      await fsp.writeFile(
        archivedFile,
        archivedRaw.replace('hello transcript', 'archived-only transcript'),
      );
      const bridge = fakeBridge();
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const transcript = await request(app)
        .get(`/session/${sid}/transcript`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const exported = await request(app)
        .get(`/session/${sid}/export?format=json`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(transcript.status).toBe(200);
      expect(JSON.stringify(transcript.body)).toContain('hello transcript');
      expect(JSON.stringify(transcript.body)).not.toContain(
        'archived-only transcript',
      );
      expect(exported.status).toBe(200);
      expect(exported.text).toContain(sid);
      // Daemon-local read: the active copy is served without the bridge page.
      expect(bridge.sessionTranscriptCalls).toEqual([]);
    });

    it('redacts skill bodies from flat transcript events (#9234)', async () => {
      const sid = '55555555-bbbb-cccc-dddd-aaaaaaaaaaab';
      const bridge = fakeBridge();
      await writeTranscriptSession(sid);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
        workspaceRegistry: createWorkspaceRegistry([
          makeWorkspaceRuntimeForTest({
            workspaceId: 'primary-id',
            workspaceCwd: wsDir,
            primary: true,
            trusted: true,
            bridge,
          }),
        ]),
      });

      const res = await request(app)
        .get(`/session/${sid}/transcript`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      // The default route reads daemon-local and applies the same SDK-surface
      // redaction as the workspace route; persisted replay never carries the
      // live available_commands_update skill bodies, so the redaction itself
      // is pinned at the shared helper the route wires in.
      const { omitSkillDetailsForSdkSurface } = await import(
        './skill-details-redaction.js'
      );
      const shaped = omitSkillDetailsForSdkSurface({
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'help', description: 'Help' },
            { name: 'workflows', description: 'Manage workflows' },
          ],
          _meta: {
            availableSkills: ['bugfix'],
            availableSkillDetails: [
              { name: 'bugfix', body: 'x'.repeat(600_000) },
            ],
          },
        },
      }) as { data: Record<string, unknown> };
      expect(shaped.data['availableCommands']).toEqual([
        { name: 'help', description: 'Help' },
        { name: 'workflows', description: 'Manage workflows' },
      ]);
      const meta = shaped.data['_meta'] as Record<string, unknown>;
      expect(meta['availableSkills']).toEqual(['bugfix']);
      expect(meta).not.toHaveProperty('availableSkillDetails');
      expect(JSON.stringify(shaped)).not.toContain('x'.repeat(64));
      expect(bridge.sessionTranscriptCalls).toEqual([]);
    });

    it('redacts workflows from untrusted transcript events', async () => {
      const sid = '55555555-bbbb-cccc-dddd-aaaaaaaaaaad';
      const commandsEvent = {
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'help', description: 'Help' },
            { name: 'workflows', description: 'Manage workflows' },
          ],
        },
      } satisfies Omit<BridgeEvent, 'id'>;
      const bridge = fakeBridge();
      await writeTranscriptSession(sid);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
        workspaceRegistry: createWorkspaceRegistry([
          makeWorkspaceRuntimeForTest({
            workspaceId: 'primary-id',
            workspaceCwd: wsDir,
            primary: true,
            trusted: false,
            bridge,
          }),
        ]),
      });

      const res = await request(app)
        .get(`/session/${sid}/transcript`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      // Untrusted-workflow redaction is wired through the same shared helper
      // as the workspace route; pin the redaction at that helper.
      const { redactWorkflowsFromAvailableCommandsEvent } = await import(
        './workflow-session-gate.js'
      );
      const redacted = redactWorkflowsFromAvailableCommandsEvent(commandsEvent);
      expect(redacted.data.availableCommands).toEqual([
        { name: 'help', description: 'Help' },
      ]);
      expect(commandsEvent.data.availableCommands).toHaveLength(2);
      expect(bridge.sessionTranscriptCalls).toEqual([]);
    });

    it('forwards an exclusive persisted-record boundary', async () => {
      const sid = '55555555-bbbb-cccc-dddd-bbbbbbbbbbbb';
      const bridge = fakeBridge();
      await writeTranscriptSession(sid);
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const res = await request(app)
        .get(
          `/session/${sid}/transcript?limit=100&beforeRecordId=${sid}-user-1`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      // The boundary is exclusive: nothing precedes the first record.
      expect(res.body.events).toEqual([]);
      expect(res.body.hasMore).toBe(false);
      expect(bridge.sessionTranscriptCalls).toEqual([]);
    });
  });
});

describe('createServeApp transcript owning-workspace routing', () => {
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
