/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { Storage } from '../config/storage.js';
import { buildSessionRecoveryPlanFromApiHistory } from '../core/session-recovery.js';
import { SessionService } from './sessionService.js';
import { SessionTranscriptReader } from './session-transcript-reader.js';

it('retains an unanswered parent prompt as context and retries only the side task input', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-side-task-'));
  const parent = '11111111-1111-4111-8111-111111111111';
  const child = '22222222-2222-4222-8222-222222222222';
  const message = { role: 'user', parts: [{ text: 'same input' }] };
  const prompt = {
    uuid: 'u1',
    parentUuid: null,
    sessionId: parent,
    promptId: `${parent}########1`,
    timestamp: '2026-12-01T00:00:00.000Z',
    type: 'user',
    provenance: 'real_user',
    cwd: dir,
    version: '1.0.0',
    message,
  };
  Storage.setRuntimeBaseDir(dir, dir);
  try {
    const service = new SessionService(dir);
    const reader = new SessionTranscriptReader(dir);
    const source = reader.getSessionFilePath(parent);
    await fs.mkdir(path.dirname(source), { recursive: true });
    await fs.writeFile(source, JSON.stringify(prompt) + '\n');
    const { filePath } = await service.forkSession(parent, child, {
      source: { sourceType: 'side_task', sourceId: parent },
    });
    const recover = async (sessionId: string) => {
      const projection = await reader.readRestoreProjection(sessionId, {
        replay: { kind: 'none' },
      });
      return buildSessionRecoveryPlanFromApiHistory({
        sessionId,
        apiHistory: projection!.runtime.apiHistory,
        historyGaps: projection!.runtime.historyGaps,
      });
    };
    const inherited = await recover(child);
    expect(inherited.originalApiHistory).toMatchObject([message]);
    expect(inherited.kind).toBe('clean');
    expect(inherited.canContinue).toBe(false);
    expect(
      buildSessionRecoveryPlanFromApiHistory({
        sessionId: child,
        apiHistory: inherited.originalApiHistory,
        historyGaps: [{ childUuid: 'u1', missingParentUuid: 'missing' }],
      }).kind,
    ).toBe('degraded_history');
    expect((await recover(parent)).kind).toBe('interrupted_prompt');

    const branch = '33333333-3333-4333-8333-333333333333';
    await service.forkSession(parent, branch);
    expect((await recover(branch)).kind).toBe('interrupted_prompt');

    await fs.appendFile(
      filePath,
      JSON.stringify({
        ...prompt,
        sessionId: child,
        uuid: 'u2',
        parentUuid: 'u1',
        promptId: `${child}########2`,
      }) + '\n',
    );
    const own = await recover(child);
    expect(own.kind).toBe('interrupted_prompt');
    expect(own.continuation?.parts).toEqual(message.parts);
    const call = {
      ...prompt,
      type: 'assistant',
      uuid: 'call',
      parentUuid: 'u1',
      message: {
        role: 'model',
        parts: [{ functionCall: { id: 'tool', name: 'todo_write' } }],
      },
    };
    const result = {
      ...prompt,
      type: 'tool_result',
      uuid: 'result',
      parentUuid: 'call',
      message: {
        role: 'user',
        parts: [
          {
            functionResponse: { id: 'tool', name: 'todo_write', response: {} },
          },
        ],
      },
    };
    for (const record of [call, result]) {
      await fs.appendFile(source, JSON.stringify(record) + '\n');
      const side = randomUUID();
      const ordinary = randomUUID();
      await service.forkSession(parent, side, {
        source: { sourceType: 'side_task', sourceId: parent },
      });
      await service.forkSession(parent, ordinary);
      expect((await recover(side)).kind).toBe('clean');
      expect((await recover(ordinary)).kind).toBe(
        record === call ? 'interrupted_turn' : 'interrupted_prompt',
      );
    }
  } finally {
    Storage.setRuntimeBaseDir(null);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
