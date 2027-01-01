/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  clearPersistedSessionListCacheForTest,
  listWorkspaceSessionsForResponse,
} from './session-list.js';

function makeSessionId(index: number): string {
  return `bbbbbbbb-cccc-4ddd-8eee-${String(index).padStart(12, '0')}`;
}

function writeTranscript(
  chatsDir: string,
  sessionId: string,
  workspaceCwd: string,
  timestamp: string,
): void {
  fs.mkdirSync(chatsDir, { recursive: true });
  const record = {
    uuid: `rec-${sessionId}`,
    parentUuid: null,
    sessionId,
    timestamp,
    type: 'user',
    cwd: workspaceCwd,
    version: '0.30.3',
    message: { role: 'user', parts: [{ text: `prompt ${sessionId}` }] },
  };
  fs.writeFileSync(
    path.join(chatsDir, `${sessionId}.jsonl`),
    `${JSON.stringify(record)}\n`,
    'utf8',
  );
}

function createEmptyBridge(): AcpSessionBridge {
  return {
    listWorkspaceSessions: () => [],
  } as unknown as AcpSessionBridge;
}

describe('session list optimized page selection', () => {
  let runtimeBaseDir: string;
  let workspaceCwd: string;
  let chatsDir: string;
  const bridge = createEmptyBridge();

  beforeEach(() => {
    clearPersistedSessionListCacheForTest();
    runtimeBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-opt-rt-'));
    workspaceCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-opt-ws-'));
    chatsDir = new SessionService(workspaceCwd, {
      runtimeBaseDir,
    }).getChatsDirForArchiveState('active');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearPersistedSessionListCacheForTest();
    fs.rmSync(runtimeBaseDir, { recursive: true, force: true });
    fs.rmSync(workspaceCwd, { recursive: true, force: true });
  });

  it('pages organized results without re-parsing persisted activity keys on cached re-reads', async () => {
    const total = 60;
    const timestamps: string[] = [];
    for (let i = 0; i < total; i += 1) {
      const timestamp = new Date(
        Date.UTC(2026, 5, 1, 0, 0, 0) + i * 60_000,
      ).toISOString();
      timestamps.push(timestamp);
      writeTranscript(chatsDir, makeSessionId(i), workspaceCwd, timestamp);
    }

    const options = { view: 'organized' as const, size: 5 };
    const first = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir },
    );
    expect(first.sessions).toHaveLength(5);
    expect(first.nextCursor).toBeDefined();

    const dateParseSpy = vi.spyOn(Date, 'parse');
    const second = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir },
    );
    expect(second.sessions.map((s) => s.sessionId)).toEqual(
      first.sessions.map((s) => s.sessionId),
    );
    const pageIds = new Set(second.sessions.map((s) => s.sessionId));
    const nonPageTimestamps = new Set(
      timestamps.filter((_, index) => !pageIds.has(makeSessionId(index))),
    );
    const reparsedNonPage = dateParseSpy.mock.calls.filter(([value]) =>
      nonPageTimestamps.has(String(value)),
    );
    expect(reparsedNonPage).toHaveLength(0);

    const seen = new Set<string>();
    let cursor = first.nextCursor;
    for (const row of first.sessions) seen.add(row.sessionId);
    while (cursor !== undefined) {
      const page = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { ...options, cursor },
        { runtimeBaseDir },
      );
      expect(page.sessions).toHaveLength(5);
      for (const row of page.sessions) {
        expect(seen.has(row.sessionId)).toBe(false);
        seen.add(row.sessionId);
      }
      cursor = page.nextCursor;
    }
    expect(seen.size).toBe(total);
  });
});
