/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as jsonl from '../utils/jsonl-utils.js';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  boundSessionTitleHistory,
  extractTitleTimelineFromJsonlFile,
  MAX_SESSION_TITLE_HISTORY_ENTRIES,
  moveSessionTitleSidecar,
  readSessionTitleSidecar,
  removeSessionTitleSidecar,
  resolveSessionTitleHistoryResult,
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from './session-title-sidecar.js';

describe('session title sidecar', () => {
  let dir: string;
  const sessionId = '550e8400-e29b-41d4-a716-446655440000';

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'qwen-title-sidecar-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips a display name with its source', () => {
    const filePath = sessionTitleSidecarPath(dir, sessionId);
    expect(
      writeSessionTitleSidecar(filePath, '  CI 验证与复验  ', 'manual'),
    ).toBe(true);

    const stored = JSON.parse(readFileSync(filePath, 'utf8'));
    expect(stored).toMatchObject({
      version: 1,
      displayName: 'CI 验证与复验',
      source: 'manual',
    });
    expect(readSessionTitleSidecar(filePath)).toMatchObject({
      displayName: 'CI 验证与复验',
      source: 'manual',
    });
  });

  it('rejects empty names and unknown sources', () => {
    const filePath = sessionTitleSidecarPath(dir, sessionId);
    expect(writeSessionTitleSidecar(filePath, '   ', 'prompt')).toBe(false);

    for (const record of [
      { version: 1, displayName: 'x', source: 'other' },
      { version: 2, displayName: 'x', source: 'manual' },
      { displayName: 'x', source: 'manual' },
      'not an object',
    ]) {
      writeFileSync(filePath, JSON.stringify(record));
      expect(readSessionTitleSidecar(filePath)).toBeUndefined();
    }
  });

  it('treats a broken sidecar as absent', () => {
    const filePath = sessionTitleSidecarPath(dir, sessionId);
    writeFileSync(filePath, '{"version":1,"displayName":');
    expect(readSessionTitleSidecar(filePath)).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')(
    'refuses symlinked and FIFO title sidecars without following or blocking',
    () => {
      const outside = path.join(dir, 'outside.title.json');
      writeFileSync(
        outside,
        JSON.stringify({
          version: 1,
          displayName: 'OUTSIDE TITLE',
          source: 'manual',
          updatedAt: '2026-12-03T00:00:00.000Z',
        }),
      );
      const symPath = sessionTitleSidecarPath(dir, sessionId);
      symlinkSync(outside, symPath);
      expect(readSessionTitleSidecar(symPath)).toBeUndefined();

      const fifoPath = sessionTitleSidecarPath(
        dir,
        '550e8400-e29b-41d4-a716-446655440001',
      );
      execFileSync('mkfifo', [fifoPath]);
      expect(readSessionTitleSidecar(fifoPath)).toBeUndefined();
    },
  );

  it('moves the sidecar and removes it with the session', () => {
    const from = sessionTitleSidecarPath(path.join(dir, 'chats'), sessionId);
    const toDir = path.join(dir, 'chats', 'archive');
    const to = sessionTitleSidecarPath(toDir, sessionId);
    writeSessionTitleSidecar(from, 'kept', 'prompt');
    mkdirSync(toDir, { recursive: true });

    moveSessionTitleSidecar(from, to);
    expect(readSessionTitleSidecar(from)).toBeUndefined();
    expect(readSessionTitleSidecar(to)?.displayName).toBe('kept');

    removeSessionTitleSidecar(to);
    expect(readSessionTitleSidecar(to)).toBeUndefined();
  });

  it('preserves displaced titles in bounded deduplicated history and pins earliest prompt', () => {
    const filePath = sessionTitleSidecarPath(dir, sessionId);
    writeSessionTitleSidecar(filePath, 'Original dogfooding prompt', 'prompt', {
      updatedAt: '2026-12-31T12:10:00.000Z',
    });
    // Same title rewrite does not pollute history.
    writeSessionTitleSidecar(filePath, 'Original dogfooding prompt', 'prompt', {
      updatedAt: '2026-12-31T12:11:00.000Z',
    });
    expect(readSessionTitleSidecar(filePath)?.history).toBeUndefined();

    writeSessionTitleSidecar(filePath, 'Auto worktree title', 'auto', {
      updatedAt: '2027-01-01T03:39:00.000Z',
    });
    // Idempotent re-anchor of the same auto title keeps history unchanged.
    writeSessionTitleSidecar(filePath, 'Auto worktree title', 'auto', {
      updatedAt: '2027-01-01T03:40:00.000Z',
    });
    writeSessionTitleSidecar(filePath, 'Local Managed Dog Fooding', 'manual', {
      updatedAt: '2027-01-01T04:15:00.000Z',
    });

    const sidecar = readSessionTitleSidecar(filePath);
    expect(sidecar).toMatchObject({
      version: 1,
      displayName: 'Local Managed Dog Fooding',
      source: 'manual',
    });
    expect(sidecar?.history).toEqual([
      {
        displayName: 'Original dogfooding prompt',
        source: 'prompt',
        updatedAt: '2026-12-31T12:11:00.000Z',
      },
      {
        displayName: 'Auto worktree title',
        source: 'auto',
        updatedAt: '2027-01-01T03:40:00.000Z',
      },
    ]);

    // Exceeding the cap keeps the earliest prompt pinned at index 0.
    for (let i = 0; i < MAX_SESSION_TITLE_HISTORY_ENTRIES + 5; i++) {
      writeSessionTitleSidecar(filePath, `Manual rename ${i}`, 'manual', {
        updatedAt: `2027-01-01T05:${String(i).padStart(2, '0')}:00.000Z`,
      });
    }
    const capped = readSessionTitleSidecar(filePath);
    expect(capped?.history).toHaveLength(MAX_SESSION_TITLE_HISTORY_ENTRIES);
    expect(capped?.history?.[0]).toMatchObject({
      displayName: 'Original dogfooding prompt',
      source: 'prompt',
    });
    expect(boundSessionTitleHistory([], 20)).toEqual([]);
  });

  it('keeps the opening prompt on the first title write', () => {
    const filePath = sessionTitleSidecarPath(dir, sessionId);
    writeSessionTitleSidecar(filePath, 'Renamed title', 'manual', {
      updatedAt: '2027-01-01T04:15:00.000Z',
      timeline: [
        {
          displayName: 'First user prompt',
          source: 'prompt',
          updatedAt: '2026-12-31T12:10:00.000Z',
        },
      ],
    });
    expect(readSessionTitleSidecar(filePath)?.history).toEqual([
      {
        displayName: 'First user prompt',
        source: 'prompt',
        updatedAt: '2026-12-31T12:10:00.000Z',
      },
    ]);
  });

  it('backfills the opening prompt when renaming a legacy sidecar without history', () => {
    const filePath = sessionTitleSidecarPath(dir, sessionId);
    writeSessionTitleSidecar(filePath, 'Legacy auto title', 'auto', {
      updatedAt: '2027-01-01T03:39:00.000Z',
    });
    expect(readSessionTitleSidecar(filePath)?.history).toBeUndefined();

    writeSessionTitleSidecar(filePath, 'New manual title', 'manual', {
      updatedAt: '2027-01-01T04:15:00.000Z',
      timeline: [
        {
          displayName: 'Original opening prompt',
          source: 'prompt',
          updatedAt: '2026-12-31T12:10:00.000Z',
        },
      ],
    });
    expect(readSessionTitleSidecar(filePath)?.history).toEqual([
      {
        displayName: 'Original opening prompt',
        source: 'prompt',
        updatedAt: '2026-12-31T12:10:00.000Z',
      },
      {
        displayName: 'Legacy auto title',
        source: 'auto',
        updatedAt: '2027-01-01T03:39:00.000Z',
      },
    ]);
  });

  it('reconstructs deduplicated title timeline from a legacy jsonl transcript', async () => {
    const transcriptPath = path.join(dir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-31T12:10:08.000Z',
        type: 'user',
        cwd: dir,
        version: '0.35.1',
        message: {
          role: 'user',
          parts: [{ text: 'Original Local Managed Agent goal' }],
        },
      }),
      JSON.stringify({
        uuid: 't1',
        parentUuid: 'u1',
        sessionId,
        timestamp: '2027-01-01T03:39:36.000Z',
        type: 'system',
        subtype: 'custom_title',
        cwd: dir,
        version: '0.35.1',
        systemPayload: {
          customTitle: 'Off-topic auto title',
          titleSource: 'auto',
        },
      }),
      JSON.stringify({
        uuid: 't2',
        parentUuid: 't1',
        sessionId,
        timestamp: '2027-01-01T03:40:36.000Z',
        type: 'system',
        subtype: 'custom_title',
        cwd: dir,
        version: '0.35.1',
        systemPayload: {
          customTitle: 'Off-topic auto title',
          titleSource: 'auto',
        },
      }),
    ];
    writeFileSync(transcriptPath, `${lines.join('\n')}\n`);

    const timeline = await extractTitleTimelineFromJsonlFile(transcriptPath);
    const resolved = resolveSessionTitleHistoryResult(
      {
        version: 1,
        displayName: 'Off-topic auto title',
        source: 'auto',
        updatedAt: '2027-01-01T03:40:36.000Z',
      },
      timeline,
    );
    expect(resolved.current).toEqual({
      displayName: 'Off-topic auto title',
      source: 'auto',
      updatedAt: '2027-01-01T03:40:36.000Z',
    });
    expect(resolved.history).toEqual([
      {
        displayName: 'Original Local Managed Agent goal',
        source: 'prompt',
        updatedAt: '2026-12-31T12:10:08.000Z',
      },
    ]);
  });

  it('preserves the previous sidecar on a transient read failure', () => {
    const file = sessionTitleSidecarPath(dir, sessionId);
    writeSessionTitleSidecar(file, 'Opening', 'prompt');
    writeSessionTitleSidecar(file, 'B', 'manual');
    const original = readFileSync(file, 'utf8');
    const spy = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('transient'), { code: 'EIO' });
    });
    try {
      expect(writeSessionTitleSidecar(file, 'C', 'manual')).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(readFileSync(file, 'utf8')).toBe(original);
  });

  it('recovers adjacent title records on one physical line', async () => {
    const file = path.join(dir, sessionId + '.jsonl');
    writeFileSync(
      file,
      ['A', 'B']
        .map((customTitle) =>
          JSON.stringify({
            type: 'system',
            subtype: 'custom_title',
            systemPayload: { customTitle },
          }),
        )
        .join(''),
    );
    const timeline = await extractTitleTimelineFromJsonlFile(file);
    expect(timeline?.map((h) => h.displayName)).toEqual(['A', 'B']);
  });

  it('rejects cancellation during a scan instead of returning partial history', async () => {
    const file = path.join(dir, sessionId + '.jsonl');
    writeFileSync(file, '{"type":"user"}\n'.repeat(50000));
    const controller = new AbortController();
    const reason = new Error('cancelled while reading');
    const parse = jsonl.parseLineTolerant;
    const spy = vi
      .spyOn(jsonl, 'parseLineTolerant')
      .mockImplementationOnce((line, path) => {
        const records = parse(line, path);
        controller.abort(reason);
        return records;
      });
    try {
      await expect(
        extractTitleTimelineFromJsonlFile(file, controller.signal),
      ).rejects.toBe(reason);
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
  });

  it('honors abort signals while scanning legacy transcripts', async () => {
    const transcriptPath = path.join(dir, `${sessionId}.jsonl`);
    writeFileSync(transcriptPath, '{"type":"user"}\n');
    const controller = new AbortController();
    controller.abort();
    await expect(
      extractTitleTimelineFromJsonlFile(transcriptPath, controller.signal),
    ).rejects.toThrow();
  });

  it('collapses repeated titles across toggles without keeping the current title in history', () => {
    const filePath = sessionTitleSidecarPath(dir, sessionId);
    writeSessionTitleSidecar(filePath, 'Opening prompt', 'prompt', {
      updatedAt: '2026-12-31T12:10:00.000Z',
    });
    writeSessionTitleSidecar(filePath, 'A', 'manual', {
      updatedAt: '2027-01-01T04:00:00.000Z',
    });
    writeSessionTitleSidecar(filePath, 'B', 'manual', {
      updatedAt: '2027-01-01T04:01:00.000Z',
    });
    writeSessionTitleSidecar(filePath, 'A', 'manual', {
      updatedAt: '2027-01-01T04:02:00.000Z',
    });

    let sidecar = readSessionTitleSidecar(filePath);
    expect(sidecar?.displayName).toBe('A');
    expect(sidecar?.history?.map((entry) => entry.displayName)).toEqual([
      'Opening prompt',
      'B',
    ]);
    const resolved = resolveSessionTitleHistoryResult(sidecar);
    expect(resolved.history.some((entry) => entry.displayName === 'A')).toBe(
      false,
    );

    for (let i = 0; i < 5; i++) {
      const next = i % 2 === 0 ? 'B' : 'A';
      writeSessionTitleSidecar(filePath, next, 'manual', {
        updatedAt: `2027-01-01T04:1${i}:00.000Z`,
      });
      sidecar = readSessionTitleSidecar(filePath);
      expect(sidecar?.displayName).toBe(next);
      expect(sidecar?.history?.map((entry) => entry.displayName)).toEqual([
        'Opening prompt',
        next === 'A' ? 'B' : 'A',
      ]);
    }
  });
});
