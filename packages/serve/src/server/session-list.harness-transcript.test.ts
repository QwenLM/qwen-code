/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sanitizeHarnessPath } from '@qwen-code/acp-protocol/transcript/index.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { clearChatsDirIndexCacheForTesting } from '@qwen-code/qwen-code-core/services/session-dir-index-cache.js';
import { resetSessionTranscriptIndexCacheForTest } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  clearPersistedSessionListCacheForTest,
  listWorkspaceSessionsForResponse,
} from './session-list.js';
import { createSessionExecutionEngineSelector } from '../session-execution-engine-selector.js';
import { requestedSessionIdPersistenceExists } from '../session-id-admission.js';

function writeHarnessTranscript(
  harnessDir: string,
  sessionId: string,
  cwd: string,
  prompt: string,
  title?: string,
): string {
  fs.mkdirSync(harnessDir, { recursive: true });
  const filePath = path.join(harnessDir, `${sessionId}.jsonl`);
  const entries: Array<Record<string, unknown>> = [
    {
      type: 'user',
      uuid: `${sessionId}-u1`,
      parentUuid: null,
      isSidechain: false,
      userType: 'external',
      cwd,
      sessionId,
      version: '1.0.0',
      timestamp: '2026-04-01T10:00:00.000Z',
      message: { role: 'user', content: prompt },
    },
    {
      type: 'assistant',
      uuid: `${sessionId}-a1`,
      parentUuid: `${sessionId}-u1`,
      isSidechain: false,
      userType: 'external',
      cwd,
      sessionId,
      version: '1.0.0',
      timestamp: '2026-04-01T10:00:03.000Z',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'qwen3-coder-plus',
        stop_reason: 'end_turn',
        stop_sequence: null,
        content: [{ type: 'text', text: 'Answer' }],
      },
    },
  ];
  if (title) {
    entries.push({
      type: 'custom-title',
      sessionId,
      customTitle: title,
    });
  }
  fs.writeFileSync(
    filePath,
    entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
  );
  return filePath;
}

describe('serve session-list, engine selection, and ID conflict for Harness transcripts', () => {
  let tmpRoot: string;
  let runtimeBaseDir: string;
  let workspaceCwd: string;
  let harnessDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-serve-harness-'));
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    workspaceCwd = path.join(tmpRoot, 'Repo');
    fs.mkdirSync(workspaceCwd, { recursive: true });
    harnessDir = path.join(
      runtimeBaseDir,
      'projects',
      sanitizeHarnessPath(workspaceCwd),
    );
    clearPersistedSessionListCacheForTest();
    clearChatsDirIndexCacheForTesting();
    resetSessionTranscriptIndexCacheForTest();
  });

  afterEach(() => {
    clearPersistedSessionListCacheForTest();
    clearChatsDirIndexCacheForTesting();
    resetSessionTranscriptIndexCacheForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('lists new-format sessions, prefers new-format on collision, and invalidates cache when new files appear', async () => {
    const sharedId = '11111111-aaaa-4111-8111-111111111111';
    const newId = '22222222-bbbb-4222-8222-222222222222';
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const chatsDir = service.getChatsDirForArchiveState('active');
    fs.mkdirSync(chatsDir, { recursive: true });

    // Legacy copy for sharedId
    fs.writeFileSync(
      path.join(chatsDir, `${sharedId}.jsonl`),
      JSON.stringify({
        uuid: 'legacy-1',
        parentUuid: null,
        sessionId: sharedId,
        timestamp: '2026-04-01T08:00:00.000Z',
        type: 'user',
        cwd: workspaceCwd,
        version: '0.32.0',
        message: { role: 'user', parts: [{ text: 'Legacy prompt' }] },
      }) + '\n',
    );

    // Initial catalog load sees legacy session
    const first = await listWorkspaceSessionsForResponse(
      undefined,
      workspaceCwd,
      { view: 'organized' },
      { runtimeBaseDir },
    );
    expect(first.sessions.map((s) => s.sessionId)).toEqual([sharedId]);
    expect(first.sessions[0]?.displayName).toBe('Legacy prompt');

    // Write Harness copy for sharedId (collision) + brand-new Harness session
    writeHarnessTranscript(
      harnessDir,
      sharedId,
      workspaceCwd,
      'Harness prompt',
      'Harness Wins',
    );
    writeHarnessTranscript(
      harnessDir,
      newId,
      workspaceCwd,
      'Brand new harness session',
    );

    // Next catalog load must immediately invalidate cache and prefer Harness
    const second = await listWorkspaceSessionsForResponse(
      undefined,
      workspaceCwd,
      { view: 'organized' },
      { runtimeBaseDir },
    );
    expect(new Set(second.sessions.map((s) => s.sessionId))).toEqual(
      new Set([sharedId, newId]),
    );
    const sharedRow = second.sessions.find((s) => s.sessionId === sharedId);
    expect(sharedRow?.displayName).toBe('Harness Wins');
  });

  it('selects legacy engine for cold restore of a Harness session and detects persisted ID conflict', async () => {
    const id = '33333333-cccc-4333-8333-333333333333';
    writeHarnessTranscript(harnessDir, id, workspaceCwd, 'Cold restore test');

    const selector = createSessionExecutionEngineSelector({
      runtimeBaseDir,
    });
    const engine = await selector({
      operation: 'load',
      request: {
        sessionId: id,
        workspaceCwd,
      },
    } as Parameters<typeof selector>[0]);
    expect(engine).toBe('legacy');

    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    expect(await requestedSessionIdPersistenceExists(service, id)).toBe(true);
    expect(
      await requestedSessionIdPersistenceExists(service, id.toUpperCase()),
    ).toBe(true);
  });
});
