/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { ApprovalMode } from '../config/approval-mode.js';
import type { AttributionSnapshot } from './commitAttribution.js';
import {
  ChatRecordingService,
  type ChatRecord,
  type ManagedSessionRecordWriter,
} from './chatRecordingService.js';
import {
  readSessionAttributionSidecarAsync,
  resolveRestoredAttributionSnapshot,
  sessionAttributionSidecarPath,
  writeFencedSessionAttributionSidecar,
  writeSessionAttributionSidecarAsync,
} from './session-attribution-sidecar.js';
import { SessionService } from './sessionService.js';
import { SessionWriterLease } from './session-writer-lease.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440101';
const FORK_ID = '550e8400-e29b-41d4-a716-446655440102';
const HISTORICAL_FORK_ID = '550e8400-e29b-41d4-a716-446655440103';

function makeSnapshot(
  promptCount: number,
  files: string[] = [`/repo/file-${promptCount}.ts`],
): AttributionSnapshot {
  const fileStates: AttributionSnapshot['fileStates'] = {};
  for (const file of files) {
    fileStates[file] = {
      aiContribution: (promptCount + 1) * 40,
      aiCreated: false,
      contentHash: `hash-${promptCount}`,
    };
  }
  return {
    type: 'attribution-snapshot',
    version: 1,
    surface: 'cli',
    fileStates,
    promptCount,
    promptCountAtLastCommit: 0,
  };
}

function makeChatRecord(
  uuid: string,
  parentUuid: string | null,
  cwd: string,
  overrides: Partial<ChatRecord> = {},
): ChatRecord {
  return {
    uuid,
    parentUuid,
    sessionId: SESSION_ID,
    timestamp: '2026-12-12T00:00:00.000Z',
    type: 'user',
    cwd,
    version: '1.0.0',
    message: { role: 'user', parts: [{ text: `msg-${uuid}` }] },
    ...overrides,
  };
}

describe('session-attribution-sidecar recording', () => {
  let root: string;
  let runtimeBaseDir: string;
  let chatsDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-attr-recording-'));
    runtimeBaseDir = path.join(root, '.qwen');
    chatsDir = path.join(
      new Storage(root, runtimeBaseDir).getProjectDir(),
      'chats',
    );
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('ChatRecordingService real-filesystem integration', () => {
    function writeTranscript(records: ChatRecord[], sessionId = SESSION_ID) {
      fs.mkdirSync(chatsDir, { recursive: true });
      const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
      fs.writeFileSync(
        filePath,
        `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
        'utf8',
      );
      return filePath;
    }

    function makeConfig(sessionId = SESSION_ID): Config {
      const storage = new Storage(root, runtimeBaseDir);
      return {
        getSessionId: () => sessionId,
        getProjectRoot: () => root,
        getCliVersion: () => '1.0.0',
        storage,
        getModel: () => 'qwen3-coder-plus',
        getAuthType: () => undefined,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getFastModel: () => undefined,
        isInteractive: () => false,
        getDebugMode: () => false,
        getToolRegistry: () => ({ getTool: () => undefined }),
        getResumedSessionData: () => undefined,
        getSessionService: () => new SessionService(root, { runtimeBaseDir }),
      } as unknown as Config;
    }

    it('writes 20 distinct turn snapshots to a single constant-size sidecar with zero JSONL attribution lines', async () => {
      const config = makeConfig();
      const recorder = new ChatRecordingService(config, undefined, false);
      const transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
      const sidecarPath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);

      for (let i = 1; i <= 20; i++) {
        recorder.recordUserMessage([{ text: `turn ${i}` }]);
        recorder.recordAttributionSnapshot(
          makeSnapshot(
            i,
            Array.from({ length: i }, (_, idx) => `/repo/src/file-${idx}.ts`),
          ),
        );
      }
      await recorder.flush();

      const lines = fs
        .readFileSync(transcriptPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as ChatRecord);
      expect(lines).toHaveLength(20);
      expect(lines.some((r) => r.subtype === 'attribution_snapshot')).toBe(
        false,
      );

      const sidecar = await readSessionAttributionSidecarAsync(sidecarPath);
      expect(sidecar?.snapshot.promptCount).toBe(20);
      expect(Object.keys(sidecar?.snapshot.fileStates ?? {})).toHaveLength(20);
    });

    it('keeps managed sessions routing attribution_snapshot through managedSink without creating a local sidecar', async () => {
      const config = makeConfig();
      const recorder = new ChatRecordingService(config, undefined, true);
      const written: ChatRecord[] = [];
      const sink: ManagedSessionRecordWriter = {
        canCarry: () => true,
        write: vi.fn(async (record: ChatRecord) => {
          written.push(record);
        }),
        project: vi.fn(async () => []),
        stopAdvancing: vi.fn(async () => {}),
        logSize: () => 0,
        commitProof: () =>
          ({
            kind: 'managed',
            logSize: 0,
            lastCommittedSeq: 0,
            activationEpoch: 1,
            headSha256: '0'.repeat(64),
          }) as unknown as ReturnType<
            ManagedSessionRecordWriter['commitProof']
          >,
      };
      const fakeLease = {
        sessionId: SESSION_ID,
        ownerId: 'owner-1',
        transcriptPath: path.join(chatsDir, `${SESSION_ID}.jsonl`),
        isReleased: false,
        appendJsonLine: vi.fn(async () => {}),
        assertOwnedAndUnchanged: vi.fn(async () => {}),
        release: vi.fn(async () => {}),
        sealForHandoff: vi.fn(async () => {}),
      } as unknown as SessionWriterLease;

      recorder.bindManagedSink(sink);
      recorder.activate(fakeLease);
      recorder.recordAttributionSnapshot(makeSnapshot(7));
      await recorder.flush();

      expect(written.map((r) => r.subtype)).toEqual(['attribution_snapshot']);
      expect(written[0].systemPayload).toEqual({ snapshot: makeSnapshot(7) });
      expect(
        fs.existsSync(sessionAttributionSidecarPath(chatsDir, SESSION_ID)),
      ).toBe(false);
    });

    it('retries an identical managed snapshot after a synchronous append failure', async () => {
      const config = makeConfig();
      const recorder = new ChatRecordingService(config, undefined, true);
      const written: ChatRecord[] = [];
      const sink: ManagedSessionRecordWriter = {
        canCarry: () => true,
        write: vi.fn(async (record: ChatRecord) => {
          written.push(record);
        }),
        project: vi.fn(async () => []),
        stopAdvancing: vi.fn(async () => {}),
        logSize: () => 0,
        commitProof: () =>
          ({
            kind: 'managed',
            logSize: 0,
            lastCommittedSeq: 0,
            activationEpoch: 1,
            headSha256: '0'.repeat(64),
          }) as unknown as ReturnType<
            ManagedSessionRecordWriter['commitProof']
          >,
      };
      const fakeLease = {
        sessionId: SESSION_ID,
        ownerId: 'owner-1',
        transcriptPath: path.join(chatsDir, `${SESSION_ID}.jsonl`),
        isReleased: false,
        appendJsonLine: vi.fn(async () => {}),
        assertOwnedAndUnchanged: vi.fn(async () => {}),
        release: vi.fn(async () => {}),
        sealForHandoff: vi.fn(async () => {}),
      } as unknown as SessionWriterLease;
      recorder.bindManagedSink(sink);
      recorder.activate(fakeLease);

      const append = vi
        .spyOn(
          recorder as unknown as { appendRecord: (r: ChatRecord) => unknown },
          'appendRecord',
        )
        .mockImplementationOnce(() => {
          throw new Error('sync append failure');
        });
      try {
        recorder.recordAttributionSnapshot(makeSnapshot(7));
        await recorder.flush();
        expect(written).toHaveLength(0);

        // Same bytes: the dedup key must not have been committed by the
        // attempt that threw before the record was appended.
        recorder.recordAttributionSnapshot(makeSnapshot(7));
        await recorder.flush();
      } finally {
        append.mockRestore();
        await recorder.close();
      }
      expect(written.map((r) => r.subtype)).toEqual(['attribution_snapshot']);
      expect(written[0].systemPayload).toEqual({ snapshot: makeSnapshot(7) });
    });

    it('drops the sidecar on rewind so resume cannot restore the pre-rewind state', async () => {
      const recorder = new ChatRecordingService(makeConfig(), undefined, false);
      const sidecarPath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      for (let i = 1; i <= 3; i++) {
        recorder.recordUserMessage([{ text: `turn ${i}` }]);
        recorder.recordAttributionSnapshot(makeSnapshot(i));
      }
      await recorder.flush();
      expect(
        (await readSessionAttributionSidecarAsync(sidecarPath))?.snapshot
          .promptCount,
      ).toBe(3);

      recorder.rewindRecording(1, { truncatedCount: 2 });
      await recorder.flush();

      expect(fs.existsSync(sidecarPath)).toBe(false);
      const service = new SessionService(root, { runtimeBaseDir });
      const resumed = await service.loadSession(SESSION_ID);
      expect(resumed?.attributionSnapshot).toBeUndefined();
      expect(
        resolveRestoredAttributionSnapshot(
          resumed!.conversation.messages,
          resumed?.attributionSnapshot,
        ),
      ).toBeUndefined();

      recorder.recordUserMessage([{ text: 'after rewind' }]);
      recorder.recordAttributionSnapshot(
        makeSnapshot(2, ['/repo/after-rewind.ts']),
      );
      await recorder.flush();
      expect(
        (await readSessionAttributionSidecarAsync(sidecarPath))?.snapshot
          .promptCount,
      ).toBe(2);
      await recorder.close();
    });

    it('falls back to the retained legacy record after rewinding an upgraded session', async () => {
      fs.mkdirSync(chatsDir, { recursive: true });
      const transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
      const records: ChatRecord[] = [];
      let parent: string | null = null;
      for (let i = 1; i <= 3; i++) {
        const user = makeChatRecord(`u${i}`, parent, root);
        records.push(user);
        const attr = makeChatRecord(`attr${i}`, user.uuid, root, {
          type: 'system',
          subtype: 'attribution_snapshot',
          message: undefined,
          systemPayload: { snapshot: makeSnapshot(i) },
        });
        records.push(attr);
        parent = attr.uuid;
      }
      fs.writeFileSync(
        transcriptPath,
        `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
        'utf8',
      );
      const sidecarPath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      await writeSessionAttributionSidecarAsync(sidecarPath, makeSnapshot(3));
      const service = new SessionService(root, { runtimeBaseDir });
      const resumed = await service.loadSession(SESSION_ID);
      const lease = await SessionWriterLease.acquire({
        runtimeBaseDir,
        processKind: 'acp',
        sessionId: SESSION_ID,
        transcriptPath,
        qwenVersion: '1.0.0',
      });
      const recorder = new ChatRecordingService(makeConfig(), undefined, true);
      recorder.activate(lease, resumed);
      try {
        recorder.rewindRecording(1, { truncatedCount: 2 });
        await recorder.flush();
      } finally {
        await recorder.close();
      }

      expect(fs.existsSync(sidecarPath)).toBe(false);
      const after = await service.loadSession(SESSION_ID);
      expect(
        resolveRestoredAttributionSnapshot(
          after!.conversation.messages,
          after?.attributionSnapshot,
        )?.promptCount,
      ).toBe(1);
    });

    it('retries an identical snapshot after a synchronous queue failure', async () => {
      const storage = new Storage(root, runtimeBaseDir);
      const config = makeConfig();
      (config as unknown as { storage: Storage }).storage = storage;
      const recorder = new ChatRecordingService(config, undefined, false);
      const sidecarPath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      const snapshot = makeSnapshot(1);
      const real = storage.getProjectDir.bind(storage);
      let failOnce = true;
      const spy = vi.spyOn(storage, 'getProjectDir').mockImplementation(() => {
        if (failOnce) {
          failOnce = false;
          throw new Error('project dir unavailable');
        }
        return real();
      });
      try {
        recorder.recordAttributionSnapshot(snapshot);
        await recorder.flush();
        expect(fs.existsSync(sidecarPath)).toBe(false);

        // Same bytes: the dedup key must not have been committed by the failed
        // attempt, or this retry would be silently skipped.
        recorder.recordAttributionSnapshot(snapshot);
        await recorder.flush();
      } finally {
        spy.mockRestore();
        await recorder.close();
      }
      expect(
        (await readSessionAttributionSidecarAsync(sidecarPath))?.snapshot
          .promptCount,
      ).toBe(1);
    });

    it('rejects a leased sidecar write when the transcript changed underneath', async () => {
      const id = HISTORICAL_FORK_ID;
      const transcriptPath = path.join(chatsDir, `${id}.jsonl`);
      fs.mkdirSync(chatsDir, { recursive: true });
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify(makeChatRecord('u1', null, root, { sessionId: id }))}\n`,
        'utf8',
      );
      const lease = await SessionWriterLease.acquire({
        runtimeBaseDir,
        processKind: 'acp',
        sessionId: id,
        transcriptPath,
        qwenVersion: '1.0.0',
      });
      const sidecarPath = sessionAttributionSidecarPath(chatsDir, id);
      try {
        await writeFencedSessionAttributionSidecar(
          sidecarPath,
          makeSnapshot(1),
          lease,
        );
        expect(
          (await readSessionAttributionSidecarAsync(sidecarPath))?.snapshot
            .promptCount,
        ).toBe(1);

        fs.appendFileSync(
          transcriptPath,
          `${JSON.stringify(makeChatRecord('u2', 'u1', root, { sessionId: id }))}\n`,
          'utf8',
        );

        await expect(
          writeFencedSessionAttributionSidecar(
            sidecarPath,
            makeSnapshot(2),
            lease,
          ),
        ).rejects.toThrow();
        expect(
          (await readSessionAttributionSidecarAsync(sidecarPath))?.snapshot
            .promptCount,
        ).toBe(1);
      } finally {
        await lease.release().catch(() => undefined);
      }
    });

    it('fences out attribution sidecar writes after archive or lease release', async () => {
      const config = makeConfig();
      const transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
      const sidecarPath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      const service = new SessionService(root, { runtimeBaseDir });

      // Legacy archive fence: after archiving the session, the old recorder
      // must not recreate an active `.attribution.json` sidecar.
      const legacy = new ChatRecordingService(config, undefined, false);
      legacy.recordUserMessage([{ text: 'before archive' }]);
      legacy.recordAttributionSnapshot(makeSnapshot(7));
      await legacy.flush();
      const archivedSidecar = sessionAttributionSidecarPath(
        path.join(chatsDir, 'archive'),
        SESSION_ID,
      );
      expect(
        (await readSessionAttributionSidecarAsync(sidecarPath))?.snapshot
          .promptCount,
      ).toBe(7);
      const archived = await service.archiveSessions([SESSION_ID]);
      expect(archived.archived).toEqual([SESSION_ID]);

      legacy.recordAttributionSnapshot(makeSnapshot(99));
      await legacy.flush();
      expect(fs.existsSync(sidecarPath)).toBe(false);
      // The pre-archive write of 7 above is the control: this recorder's
      // persistence is alive, so the absent active path is the fence at work
      // rather than a writer that never wrote anything.
      expect(
        (await readSessionAttributionSidecarAsync(archivedSidecar))?.snapshot
          .promptCount,
      ).toBe(7);

      // Leased writer fence: once the real lease is released, writeFenced rejects.
      const leasedId = FORK_ID;
      const leasedTranscript = path.join(chatsDir, `${leasedId}.jsonl`);
      fs.mkdirSync(chatsDir, { recursive: true });
      fs.writeFileSync(
        leasedTranscript,
        `${JSON.stringify(makeChatRecord('u1', null, root, { sessionId: leasedId }))}\n`,
        'utf8',
      );
      const lease = await SessionWriterLease.acquire({
        runtimeBaseDir,
        processKind: 'acp',
        sessionId: leasedId,
        transcriptPath: leasedTranscript,
        qwenVersion: '1.0.0',
      });
      const leasedSidecar = sessionAttributionSidecarPath(chatsDir, leasedId);
      await writeFencedSessionAttributionSidecar(
        leasedSidecar,
        makeSnapshot(1),
        lease,
      );
      expect(
        (await readSessionAttributionSidecarAsync(leasedSidecar))?.snapshot
          .promptCount,
      ).toBe(1);
      await lease.release();
      await expect(
        writeFencedSessionAttributionSidecar(
          leasedSidecar,
          makeSnapshot(2),
          lease,
        ),
      ).rejects.toThrow();
      expect(
        (await readSessionAttributionSidecarAsync(leasedSidecar))?.snapshot
          .promptCount,
      ).toBe(1);
      expect(fs.existsSync(transcriptPath)).toBe(false);
    });

    it('does not re-append legacy attribution_snapshot to JSONL during restoreToolBranch on local sessions', async () => {
      const promptId = `${SESSION_ID}########1`;
      const callArgs = { file_path: '/repo/a.ts' };
      const transcriptPath = writeTranscript([
        makeChatRecord('u1', null, root, { promptId }),
        makeChatRecord('a1', 'u1', root, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              { functionCall: { id: 'call-1', name: 'edit', args: callArgs } },
            ],
          },
        }),
        makeChatRecord('tr1', 'a1', root, {
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'call-1',
                  name: 'edit',
                  response: { output: 'old' },
                },
              },
            ],
          },
        }),
        makeChatRecord('title1', 'tr1', root, {
          type: 'system',
          subtype: 'custom_title',
          message: undefined,
          systemPayload: { customTitle: 'Keep Me', titleSource: 'manual' },
        }),
        makeChatRecord('attr-legacy', 'title1', root, {
          type: 'system',
          subtype: 'attribution_snapshot',
          message: undefined,
          systemPayload: { snapshot: makeSnapshot(1) },
        }),
      ]);
      const service = new SessionService(root, { runtimeBaseDir });
      const sidecarPath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      await writeSessionAttributionSidecarAsync(sidecarPath, makeSnapshot(9));
      const resumed = await service.loadSession(SESSION_ID);
      expect(resumed).toBeDefined();

      const storage = new Storage(root, runtimeBaseDir);
      const config = {
        getSessionId: () => SESSION_ID,
        getProjectRoot: () => root,
        getCliVersion: () => '1.0.0',
        storage,
        getModel: () => 'qwen3-coder-plus',
        getAuthType: () => undefined,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getFastModel: () => undefined,
        isInteractive: () => false,
        getDebugMode: () => false,
        getToolRegistry: () => ({ getTool: () => undefined }),
        getResumedSessionData: () => resumed,
        getSessionService: () => service,
      } as unknown as Config;

      const lease = await SessionWriterLease.acquire({
        runtimeBaseDir,
        processKind: 'acp',
        sessionId: SESSION_ID,
        transcriptPath,
        qwenVersion: '1.0.0',
      });
      const recorder = new ChatRecordingService(config, undefined, true);
      recorder.activate(lease, resumed);
      try {
        // Record through the recorder so the dedup key is set before the
        // restore; the identical snapshot below must still be written again.
        recorder.recordAttributionSnapshot(makeSnapshot(9));
        await recorder.flush();
        const restored = await recorder.restoreToolBranch({
          sessionId: SESSION_ID,
          originalCallId: 'call-1',
          name: 'edit',
          args: callArgs,
          promptId,
          execution: { callId: 'call-2', name: 'edit', args: callArgs },
          responseParts: [
            {
              functionResponse: {
                id: 'call-2',
                name: 'edit',
                response: { output: 'new' },
              },
            },
          ],
          toolCallResult: {
            callId: 'call-2',
            status: 'success',
            resultDisplay: 'updated',
          },
          truncatedCount: 1,
          survivingFileHistorySnapshots: [],
          isCurrent: () => true,
        });
        expect(restored).toBe(true);
        await recorder.flush();
        expect(fs.existsSync(sidecarPath)).toBe(false);

        recorder.recordAttributionSnapshot(makeSnapshot(9));
        await recorder.flush();
        expect(
          (await readSessionAttributionSidecarAsync(sidecarPath))?.snapshot
            .promptCount,
        ).toBe(9);
      } finally {
        await recorder.close();
      }

      const allRecords = fs
        .readFileSync(transcriptPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as ChatRecord);
      const rewindIdx = allRecords.findIndex((r) => r.subtype === 'rewind');
      expect(rewindIdx).toBeGreaterThan(-1);
      const postRewind = allRecords.slice(rewindIdx + 1);
      expect(postRewind.some((r) => r.subtype === 'custom_title')).toBe(true);
      expect(postRewind.some((r) => r.subtype === 'attribution_snapshot')).toBe(
        false,
      );
    });

    it('refuses a leased write when the lease is released inside the pre-write assert', async () => {
      const id = FORK_ID;
      const transcriptPath = path.join(chatsDir, `${id}.jsonl`);
      fs.mkdirSync(chatsDir, { recursive: true });
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify(makeChatRecord('u1', null, root, { sessionId: id }))}\n`,
        'utf8',
      );
      const lease = await SessionWriterLease.acquire({
        runtimeBaseDir,
        processKind: 'acp',
        sessionId: id,
        transcriptPath,
        qwenVersion: '1.0.0',
      });
      const sidecarPath = sessionAttributionSidecarPath(chatsDir, id);
      const realAssert = lease.assertOwnedAndUnchanged.bind(lease);
      const spy = vi
        .spyOn(lease, 'assertOwnedAndUnchanged')
        .mockImplementation(async () => {
          await realAssert();
          await lease.release();
        });
      try {
        await expect(
          writeFencedSessionAttributionSidecar(
            sidecarPath,
            makeSnapshot(2),
            lease,
          ),
        ).rejects.toThrow();
        expect(fs.existsSync(sidecarPath)).toBe(false);
      } finally {
        spy.mockRestore();
        await lease.release().catch(() => undefined);
      }
    });
  });
});
