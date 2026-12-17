/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Storage } from '../config/storage.js';
import { compactSessionTranscript } from './session-transcript-compactor.js';
import { SessionTranscriptReader } from './session-transcript-reader.js';
import {
  readSessionTelemetrySidecarRecords,
  sessionTelemetrySidecarPath,
} from './session-telemetry-sidecar.js';

const SESSION_ID = randomUUID();
const TS = '2026-12-16T00:00:00.000Z';

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function createFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'compact-telemetry-'));
  roots.push(root);
  const workspaceDir = path.join(root, 'workspace');
  const runtimeBaseDir = path.join(root, 'runtime');
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(runtimeBaseDir, { recursive: true });
  const storage = new Storage(workspaceDir, runtimeBaseDir);
  const chatsDir = path.join(storage.getProjectDir(), 'chats');
  await mkdir(chatsDir, { recursive: true });
  const filePath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
  const sidecarPath = sessionTelemetrySidecarPath(chatsDir, SESSION_ID);
  const newReader = () =>
    new SessionTranscriptReader(workspaceDir, undefined, runtimeBaseDir, {
      allowPersistedIndexCache: false,
    });
  return {
    workspaceDir,
    runtimeBaseDir,
    chatsDir,
    filePath,
    sidecarPath,
    newReader,
  };
}

function baseRecord(uuid: string, parentUuid: string | null) {
  return {
    uuid,
    parentUuid,
    sessionId: SESSION_ID,
    timestamp: TS,
    cwd: '/ws',
    version: '0.30.3',
  };
}

function userRecord(uuid: string, parentUuid: string | null) {
  return {
    ...baseRecord(uuid, parentUuid),
    type: 'user',
    promptId: `${SESSION_ID}########1`,
    message: { role: 'user', parts: [{ text: 'hello' }] },
  };
}

function assistantRecord(uuid: string, parentUuid: string | null) {
  return {
    ...baseRecord(uuid, parentUuid),
    type: 'assistant',
    model: 'qwen3',
    message: { role: 'model', parts: [{ text: 'world' }] },
  };
}

function customTitleRecord(
  uuid: string,
  parentUuid: string | null,
  title = 'Shared Title',
) {
  return {
    ...baseRecord(uuid, parentUuid),
    type: 'system',
    subtype: 'custom_title',
    systemPayload: { customTitle: title, titleSource: 'user' },
  };
}

function attributionSnapshotRecord(uuid: string, parentUuid: string | null) {
  return {
    ...baseRecord(uuid, parentUuid),
    type: 'system',
    subtype: 'attribution_snapshot',
    systemPayload: {
      snapshot: {
        type: 'attribution-snapshot',
        version: 1,
        surface: 'cli',
        fileStates: {},
        promptCount: 1,
        promptCountAtLastCommit: 0,
      },
    },
  };
}

function telemetrySidecarRecord(
  uuid: string,
  parentUuid: string | null,
  executionId: string,
) {
  return {
    ...baseRecord(uuid, parentUuid),
    type: 'system',
    subtype: 'ui_telemetry',
    systemPayload: {
      uiEvent: {
        'event.name': 'qwen-code.api_response',
        'event.timestamp': TS,
        execution_id: executionId,
        model: 'qwen3',
        duration_ms: 5,
        input_token_count: 1,
        output_token_count: 1,
        cached_content_token_count: 0,
        thoughts_token_count: 0,
        total_token_count: 2,
      },
    },
  };
}

function serializeLines(records: ReadonlyArray<Record<string, unknown>>) {
  return `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
}

describe('transcript compaction telemetry sidecar anchoring', () => {
  it('folds sidecar parentUuid from a removed duplicate custom_title onto the retained ancestor', async () => {
    const fx = await createFixture();
    await writeFile(
      fx.filePath,
      serializeLines([
        userRecord('u1', null),
        customTitleRecord('c1', 'u1'),
        assistantRecord('a1', 'c1'),
        customTitleRecord('c2', 'a1'),
      ]),
    );
    await writeFile(
      fx.sidecarPath,
      serializeLines([telemetrySidecarRecord('t1', 'c1', 'exec-c1')]),
    );

    const before = await fx.newReader().readPage(SESSION_ID, { limit: 20 });
    expect(before.records.map((r) => r.uuid)).toContain('t1');

    const result = await compactSessionTranscript({
      filePath: fx.filePath,
      runtimeBaseDir: fx.runtimeBaseDir,
      sessionId: SESSION_ID,
      processKind: 'daemon',
    });
    expect(result.status).toBe('compacted');
    expect(result.removedRecords.redundantReanchors).toBe(1);

    const sidecar = await readSessionTelemetrySidecarRecords(fx.sidecarPath);
    expect(sidecar.map((r) => [r.uuid, r.parentUuid])).toEqual([['t1', 'u1']]);

    const after = await fx.newReader().readPage(SESSION_ID, { limit: 20 });
    expect(after.records.map((r) => r.uuid)).toContain('t1');
  });

  it('folds sidecar parentUuid from a removed inline attribution_snapshot onto the retained ancestor', async () => {
    const fx = await createFixture();
    await writeFile(
      fx.filePath,
      serializeLines([
        userRecord('u1', null),
        attributionSnapshotRecord('snap1', 'u1'),
        assistantRecord('a1', 'snap1'),
      ]),
    );
    await writeFile(
      fx.sidecarPath,
      serializeLines([telemetrySidecarRecord('t2', 'snap1', 'exec-snap')]),
    );

    const result = await compactSessionTranscript({
      filePath: fx.filePath,
      runtimeBaseDir: fx.runtimeBaseDir,
      sessionId: SESSION_ID,
      processKind: 'daemon',
    });
    expect(result.status).toBe('compacted');
    expect(result.removedRecords.attributionSnapshots).toBe(1);

    const sidecar = await readSessionTelemetrySidecarRecords(fx.sidecarPath);
    expect(sidecar.map((r) => [r.uuid, r.parentUuid])).toEqual([['t2', 'u1']]);

    const after = await fx.newReader().readPage(SESSION_ID, { limit: 20 });
    expect(after.records.map((r) => r.uuid)).toContain('t2');
  });

  it('leaves sidecar records anchored on retained transcripts untouched', async () => {
    const fx = await createFixture();
    const sidecarRaw = serializeLines([
      telemetrySidecarRecord('t3', 'u1', 'exec-retained'),
    ]);
    await writeFile(
      fx.filePath,
      serializeLines([
        userRecord('u1', null),
        customTitleRecord('c1', 'u1'),
        assistantRecord('a1', 'c1'),
        customTitleRecord('c2', 'a1'),
      ]),
    );
    await writeFile(fx.sidecarPath, sidecarRaw);

    const result = await compactSessionTranscript({
      filePath: fx.filePath,
      runtimeBaseDir: fx.runtimeBaseDir,
      sessionId: SESSION_ID,
      processKind: 'daemon',
    });
    expect(result.status).toBe('compacted');
    expect(await readFile(fx.sidecarPath, 'utf8')).toBe(sidecarRaw);
  });

  it('aborts as unsafe and leaves the transcript untouched when the telemetry sidecar cannot be read', async () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    const fx = await createFixture();
    const transcriptRaw = serializeLines([
      userRecord('u1', null),
      customTitleRecord('c1', 'u1'),
      assistantRecord('a1', 'c1'),
      customTitleRecord('c2', 'a1'),
    ]);
    await writeFile(fx.filePath, transcriptRaw);
    await writeFile(
      fx.sidecarPath,
      serializeLines([telemetrySidecarRecord('t4', 'c1', 'exec-unreadable')]),
    );
    await chmod(fx.sidecarPath, 0o000);
    try {
      const result = await compactSessionTranscript({
        filePath: fx.filePath,
        runtimeBaseDir: fx.runtimeBaseDir,
        sessionId: SESSION_ID,
        processKind: 'daemon',
      });
      expect(result.status).toBe('unsafe');
      expect(result.removedRecords).toEqual({
        attributionSnapshots: 0,
        redundantReanchors: 0,
      });
      expect(await readFile(fx.filePath, 'utf8')).toBe(transcriptRaw);
    } finally {
      await chmod(fx.sidecarPath, 0o644).catch(() => undefined);
    }
  });
});
