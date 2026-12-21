/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRecord } from './chatRecordingService.js';
import type { SessionWriterLease } from './session-writer-lease.js';
import {
  appendFencedSessionTelemetrySidecarRecord,
  filterActiveTelemetrySidecarRecords,
  hasSessionTelemetrySidecar,
  mergeTelemetryRecordsIntoMessages,
  probeSessionTelemetrySidecar,
  pruneSessionTelemetrySidecar,
  readSessionTelemetrySidecarRecords,
  selectPageTelemetrySidecarRecords,
  sessionTelemetrySidecarPath,
  sessionTelemetrySidecarPathForTranscript,
  writeSessionTelemetrySidecarRecords,
} from './session-telemetry-sidecar.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fsPromises.mkdtemp(
    path.join(os.tmpdir(), 'telemetry-sidecar-'),
  );
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function record(
  uuid: string,
  parentUuid: string | null,
  uiEvent: Record<string, unknown>,
  extra: Partial<ChatRecord> = {},
): ChatRecord {
  return {
    uuid,
    parentUuid,
    sessionId: 's1',
    timestamp: '2026-12-16T00:00:00.000Z',
    type: 'system',
    subtype: 'ui_telemetry',
    cwd: '/project',
    version: '0.30.3',
    systemPayload: { uiEvent: uiEvent as never },
    ...extra,
  };
}

describe('session telemetry sidecar', () => {
  it('appends and reads sidecar records under lease fencing', async () => {
    const dir = await makeTempDir();
    const sidecarPath = sessionTelemetrySidecarPath(dir, 's1');
    const lease = {
      assertOwnedAndUnchanged: vi.fn().mockResolvedValue(undefined),
      isReleased: false,
    } as unknown as SessionWriterLease;

    const first = record('t1', 'u1', { 'event.name': 'tool_call' });
    const second = record('t2', 'u1', { 'event.name': 'api_response' });
    await appendFencedSessionTelemetrySidecarRecord(sidecarPath, first, lease);
    await appendFencedSessionTelemetrySidecarRecord(sidecarPath, second, lease);

    expect(lease.assertOwnedAndUnchanged).toHaveBeenCalledTimes(2);
    const loaded = await readSessionTelemetrySidecarRecords(sidecarPath);
    expect(loaded.map((item) => item.uuid)).toEqual(['t1', 't2']);
    expect(hasSessionTelemetrySidecar(path.join(dir, 's1.jsonl'))).toBe(true);
    expect(
      sessionTelemetrySidecarPathForTranscript(path.join(dir, 's1.jsonl')),
    ).toBe(sidecarPath);
  });

  it('drops telemetry from abandoned anchors and deleted prompts', async () => {
    const main: ChatRecord[] = [
      {
        uuid: 'u1',
        parentUuid: null,
        sessionId: 's1',
        timestamp: '2026-12-16T00:00:00.000Z',
        type: 'user',
        cwd: '/project',
        version: '0.30.3',
        message: { role: 'user', parts: [{ text: 'hi' }] },
      },
      {
        uuid: 'a1',
        parentUuid: 'u1',
        sessionId: 's1',
        timestamp: '2026-12-16T00:00:01.000Z',
        type: 'assistant',
        cwd: '/project',
        version: '0.30.3',
        message: { role: 'model', parts: [{ text: 'hello' }] },
      },
    ];
    const kept = record('t1', 'a1', { 'event.name': 'qwen-code.api_response' });
    const deleted = record(
      't2',
      'a1',
      { 'event.name': 'qwen-code.api_response', prompt_id: 'p-deleted' },
      { promptId: 'p-deleted' },
    );
    const abandoned = record('t3', 'rewound-tail', {
      'event.name': 'qwen-code.api_response',
    });
    const lifecycle = record('t4', 'a1', {
      'event.name': 'hook_lifecycle',
      promptId: 'p1',
    });

    const active = filterActiveTelemetrySidecarRecords(
      [kept, deleted, abandoned, lifecycle],
      {
        sessionId: 's1',
        activeUuids: new Set(['u1', 'a1']),
        deletedTelemetry: { deletedTelemetryPromptIds: ['p-deleted'] },
      },
    );
    expect(active.map((item) => item.uuid)).toEqual(['t1', 't4']);

    const merged = mergeTelemetryRecordsIntoMessages(main, active);
    expect(merged.map((item) => item.uuid)).toEqual(['u1', 'a1', 't1', 't4']);

    expect(
      selectPageTelemetrySidecarRecords(active, main, 's1').map(
        (item) => item.uuid,
      ),
    ).toEqual(['t1', 't4']);
    expect(selectPageTelemetrySidecarRecords(active, [main[0]!], 's1')).toEqual(
      [],
    );
  });

  it('prunes sidecar records matching deleted telemetry identities', async () => {
    const dir = await makeTempDir();
    const sidecarPath = sessionTelemetrySidecarPath(dir, 's1');
    await writeSessionTelemetrySidecarRecords(sidecarPath, [
      record(
        't1',
        'u1',
        { 'event.name': 'tool_call', prompt_id: 'keep' },
        {
          promptId: 'keep',
        },
      ),
      record(
        't2',
        'u1',
        { 'event.name': 'tool_call', prompt_id: 'drop' },
        {
          promptId: 'drop',
        },
      ),
    ]);

    const changed = await pruneSessionTelemetrySidecar(
      sidecarPath,
      (item) => item.promptId === 'drop',
    );
    expect(changed).toBe(true);
    const loaded = await readSessionTelemetrySidecarRecords(sidecarPath);
    expect(loaded.map((item) => item.uuid)).toEqual(['t1']);
  });

  it('probes regular files, missing paths, and directories at the sidecar path', async () => {
    const dir = await makeTempDir();

    const missingTranscript = path.join(dir, 'missing.jsonl');
    expect(probeSessionTelemetrySidecar(missingTranscript)).toEqual({
      exists: false,
      mtimeMs: undefined,
    });

    const regularTranscript = path.join(dir, 'regular.jsonl');
    const regularSidecar =
      sessionTelemetrySidecarPathForTranscript(regularTranscript);
    fs.writeFileSync(regularSidecar, '{}\n');
    const expectedMtimeMs = fs.lstatSync(regularSidecar).mtimeMs;
    const regularProbe = probeSessionTelemetrySidecar(regularTranscript);
    expect(regularProbe.exists).toBe(true);
    expect(Number.isFinite(regularProbe.mtimeMs)).toBe(true);
    expect(regularProbe.mtimeMs).toBe(expectedMtimeMs);

    const dirTranscript = path.join(dir, 'dir-sidecar.jsonl');
    fs.mkdirSync(sessionTelemetrySidecarPathForTranscript(dirTranscript));
    expect(probeSessionTelemetrySidecar(dirTranscript)).toEqual({
      exists: true,
      mtimeMs: undefined,
    });
  });

  it.skipIf(process.platform === 'win32')(
    'probes valid and dangling symlinks at the sidecar path',
    async () => {
      const dir = await makeTempDir();
      const target = path.join(dir, 'target.json');
      fs.writeFileSync(target, '{}\n');

      const validLinkTranscript = path.join(dir, 'valid-link.jsonl');
      fs.symlinkSync(
        target,
        sessionTelemetrySidecarPathForTranscript(validLinkTranscript),
      );
      expect(probeSessionTelemetrySidecar(validLinkTranscript)).toEqual({
        exists: true,
        mtimeMs: undefined,
      });

      const danglingLinkTranscript = path.join(dir, 'dangling-link.jsonl');
      fs.symlinkSync(
        path.join(dir, 'nonexistent-target.json'),
        sessionTelemetrySidecarPathForTranscript(danglingLinkTranscript),
      );
      expect(probeSessionTelemetrySidecar(danglingLinkTranscript)).toEqual({
        exists: false,
        mtimeMs: undefined,
      });
    },
  );
});
