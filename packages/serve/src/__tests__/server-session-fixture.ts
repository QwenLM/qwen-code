/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { WS_BOUND } from './server-test-fixture.js';
import { realpathSync, promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';

export let runtimeDir: string;
export let wsDir: string;

export function useSessionRuntime(prefix: string): void {
  let previousRuntimeDir: string | undefined;
  beforeEach(async () => {
    previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    runtimeDir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    wsDir = realpathSync(runtimeDir);
  });
  afterEach(async () => {
    if (previousRuntimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
    }
    await fsp.rm(runtimeDir, { recursive: true, force: true });
  });
}

export async function writeStoredSession(input: {
  sessionId: string;
  cwd: string;
  timestamp: string;
  prompt: string;
  mtime: Date;
  customTitle?: string;
  titleSource?: 'manual' | 'auto';
  state?: 'active' | 'archived';
  parentSessionId?: string;
  sourceType?: string;
  sourceId?: string;
  runtimeBaseDir?: string;
}): Promise<void> {
  const chatsDir = path.join(
    new Storage(input.cwd, input.runtimeBaseDir).getProjectDir(),
    'chats',
    ...(input.state === 'archived' ? ['archive'] : []),
  );
  await fsp.mkdir(chatsDir, { recursive: true });
  const filePath = path.join(chatsDir, `${input.sessionId}.jsonl`);
  const record = {
    uuid: `${input.sessionId}-user-1`,
    parentUuid: null,
    sessionId: input.sessionId,
    timestamp: input.timestamp,
    type: 'user',
    message: { role: 'user', parts: [{ text: input.prompt }] },
    cwd: input.cwd,
  };
  const lines = [JSON.stringify(record)];
  if (input.customTitle !== undefined) {
    lines.push(
      JSON.stringify({
        ...record,
        uuid: `${input.sessionId}-title-1`,
        parentUuid: record.uuid,
        type: 'system',
        subtype: 'custom_title',
        systemPayload: {
          customTitle: input.customTitle,
          ...(input.titleSource ? { titleSource: input.titleSource } : {}),
        },
      }),
    );
  }
  if (input.parentSessionId !== undefined) {
    // Mirror ChatRecordingService.recordParentSession: a single
    // `parent_session` system record near the head of the transcript that
    // SessionService rehydrates into the summary's parentSessionId.
    const parentRecord = {
      uuid: `${input.sessionId}-parent-1`,
      parentUuid: `${input.sessionId}-user-1`,
      sessionId: input.sessionId,
      timestamp: input.timestamp,
      type: 'system',
      subtype: 'parent_session',
      systemPayload: { parentSessionId: input.parentSessionId },
      cwd: input.cwd,
    };
    lines.push(JSON.stringify(parentRecord));
  }
  if (input.sourceType !== undefined) {
    const sourceRecord = {
      uuid: `${input.sessionId}-source-1`,
      parentUuid:
        input.parentSessionId === undefined
          ? `${input.sessionId}-user-1`
          : `${input.sessionId}-parent-1`,
      sessionId: input.sessionId,
      timestamp: input.timestamp,
      type: 'system',
      subtype: 'session_source',
      systemPayload: {
        sourceType: input.sourceType,
        ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
      },
      cwd: input.cwd,
    };
    lines.push(JSON.stringify(sourceRecord));
  }
  await fsp.writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  await fsp.utimes(filePath, input.mtime, input.mtime);
}

export async function writeStoredSessions(count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const timestamp = new Date(Date.UTC(2026, 4, 17, 12, i, 0)).toISOString();
    await writeStoredSession({
      sessionId: `550e8400-e29b-41d4-a716-44665544${String(i).padStart(4, '0')}`,
      cwd: WS_BOUND,
      timestamp,
      prompt: `prompt ${i}`,
      mtime: new Date(timestamp),
    });
  }
}

export async function writeTranscriptSession(
  sessionId: string,
  state: 'active' | 'archived' = 'active',
  workspaceCwd = wsDir,
  text = 'hello transcript',
): Promise<void> {
  const chatsDir = path.join(
    new Storage(workspaceCwd).getProjectDir(),
    'chats',
    ...(state === 'archived' ? ['archive'] : []),
  );
  await fsp.mkdir(chatsDir, { recursive: true });
  await fsp.writeFile(
    path.join(chatsDir, `${sessionId}.jsonl`),
    JSON.stringify({
      uuid: `${sessionId}-user-1`,
      parentUuid: null,
      sessionId,
      timestamp: '2026-05-28T12:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text }] },
      cwd: workspaceCwd,
      version: '1.0.0',
    }) + '\n',
  );
}

export async function appendTranscriptSystemRecord(
  sessionId: string,
  workspaceCwd: string,
  subtype: string,
  systemPayload: Record<string, string>,
): Promise<void> {
  await fsp.appendFile(
    path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
      `${sessionId}.jsonl`,
    ),
    JSON.stringify({
      uuid: `${sessionId}-${subtype}`,
      parentUuid: `${sessionId}-user-1`,
      sessionId,
      timestamp: '2026-05-28T12:00:01.000Z',
      type: 'system',
      subtype,
      systemPayload,
      cwd: workspaceCwd,
      version: '1.0.0',
    }) + '\n',
  );
}
