/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { vi } from 'vitest';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import { cloneEnvironment } from '../workspace-git-clone.js';

export const SESSION_ID = '550e8400-e29b-41d4-a716-446655440777';

export function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...cloneEnvironment(),
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

export function initRepo(dir: string, seed = path.basename(dir)): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  writeFileSync(path.join(dir, 'README.md'), `initial ${seed}\n`);
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', `init ${seed}`]);
  return git(dir, ['rev-parse', 'HEAD']);
}

export function writeSessionTranscript(
  service: SessionService,
  sessionId: string,
  cwd: string,
  parentSessionId?: string,
): string {
  const filePath = service.getSessionTranscriptPath(sessionId);
  mkdirSync(path.dirname(filePath), { recursive: true });
  const userRecord = {
    uuid: 'u1',
    parentUuid: null,
    sessionId,
    timestamp: '2026-12-23T00:00:00.000Z',
    type: 'user',
    cwd,
    version: '0.31.0',
    message: { role: 'user', parts: [{ text: 'move this worktree session' }] },
  };
  const assistantRecord = {
    uuid: 'a1',
    parentUuid: 'u1',
    sessionId,
    timestamp: '2026-12-23T00:00:01.000Z',
    type: 'assistant',
    cwd,
    version: '0.31.0',
    message: { role: 'model', parts: [{ text: 'ready' }] },
  };
  const records: Array<Record<string, unknown>> = [userRecord, assistantRecord];
  if (parentSessionId !== undefined) {
    records.push({
      uuid: 'p1',
      parentUuid: 'a1',
      sessionId,
      timestamp: '2026-12-23T00:00:02.000Z',
      type: 'system',
      subtype: 'parent_session',
      systemPayload: { parentSessionId },
      cwd,
      version: '0.31.0',
    });
  }
  writeFileSync(
    filePath,
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
  );
  return filePath;
}

export function makeIdleBridge() {
  return {
    closeSession: vi.fn(async () => {
      throw new SessionNotFoundError(SESSION_ID);
    }),
    getSessionSummary: vi.fn(() => {
      throw new SessionNotFoundError(SESSION_ID);
    }),
    hasSessionAttachments: vi.fn(async () => false),
    listWorkspaceSessions: vi.fn(() => []),
  };
}
