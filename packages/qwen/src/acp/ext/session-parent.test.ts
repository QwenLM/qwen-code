/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSessionParentController } from './session-parent.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('createSessionParentController', () => {
  it('persists parent_session idempotently and rejects invalid params', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-session-parent-'));
    tempDirs.push(dir);
    const transcript = path.join(dir, 'child.jsonl');

    const controller = createSessionParentController({
      isLive: (id) => id === 'child-1',
      getTranscriptPath: () => transcript,
      getWorkspaceCwd: () => dir,
    });

    await expect(
      controller.handle({ sessionId: 'child-1' } as never),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      controller.handle({ parentSessionId: 'parent-1' } as never),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      controller.handle({ sessionId: 'missing', parentSessionId: 'parent-1' }),
    ).rejects.toMatchObject({ code: -32602 });

    expect(
      await controller.handle({
        sessionId: 'child-1',
        parentSessionId: 'parent-1',
      }),
    ).toEqual({
      sessionId: 'child-1',
      parentSessionId: 'parent-1',
      persisted: true,
    });

    // Retry is idempotent and does not append a duplicate record.
    expect(
      await controller.handle({
        sessionId: 'child-1',
        parentSessionId: 'parent-1',
      }),
    ).toEqual({
      sessionId: 'child-1',
      parentSessionId: 'parent-1',
      persisted: true,
    });

    const lines = (await readFile(transcript, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      sessionId: 'child-1',
      type: 'system',
      subtype: 'parent_session',
      systemPayload: { parentSessionId: 'parent-1' },
    });

    // Rejects conflicting parentSessionId instead of overwriting lineage.
    await expect(
      controller.handle({
        sessionId: 'child-1',
        parentSessionId: 'parent-2',
      }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(
      (await readFile(transcript, 'utf8')).trim().split('\n'),
    ).toHaveLength(1);
  });

  it('serializes concurrent session/parent calls so only one record is appended', async () => {
    const dir = await mkdtemp(
      path.join(os.tmpdir(), 'qwen-session-parent-race-'),
    );
    tempDirs.push(dir);
    const transcript = path.join(dir, 'child.jsonl');

    const controller = createSessionParentController({
      isLive: (id) => id === 'child-race',
      getTranscriptPath: () => transcript,
      getWorkspaceCwd: () => dir,
    });

    const [r1, r2, r3] = await Promise.all([
      controller.handle({
        sessionId: 'child-race',
        parentSessionId: 'parent-A',
      }),
      controller.handle({
        sessionId: 'child-race',
        parentSessionId: 'parent-A',
      }),
      controller.handle({
        sessionId: 'child-race',
        parentSessionId: 'parent-A',
      }),
    ]);

    expect(r1).toMatchObject({ persisted: true });
    expect(r2).toMatchObject({ persisted: true });
    expect(r3).toMatchObject({ persisted: true });
    const lines = (await readFile(transcript, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(1);
  });
});
