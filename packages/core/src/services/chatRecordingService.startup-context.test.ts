/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import {
  ChatRecordingService,
  type ChatRecord,
} from './chatRecordingService.js';
import * as jsonl from '../utils/jsonl-utils.js';
import type { SessionWriterLease } from './session-writer-lease.js';

vi.mock('node:path');
vi.mock('node:child_process');
vi.mock('node:crypto', () => ({
  randomUUID: vi.fn(),
  createHash: vi.fn(() => ({
    update: vi.fn(() => ({
      digest: vi.fn(() => 'mocked-hash'),
    })),
  })),
}));
vi.mock('../utils/jsonl-utils.js');

describe('ChatRecordingService startup context recording', () => {
  let svc: ChatRecordingService;
  let uuidCounter = 0;

  beforeEach(() => {
    uuidCounter = 0;
    const returns = (value: unknown) => vi.fn().mockReturnValue(value);
    const config = {
      getSessionId: returns('test-session-id'),
      getProjectRoot: returns('/test/project/root'),
      getCliVersion: returns('1.0.0'),
      storage: {
        getProjectTempDir: returns('/test/project/root/.qwen/tmp/hash'),
        getProjectDir: returns('/test/project/root/.qwen/projects/test'),
      },
      getModel: returns('qwen-plus'),
      getAuthType: returns(undefined),
      getApprovalMode: returns(ApprovalMode.DEFAULT),
      getFastModel: returns(undefined),
      isInteractive: returns(false),
      getDebugMode: returns(false),
      getToolRegistry: returns({ getTool: returns(undefined) }),
      getResumedSessionData: returns(undefined),
    } as unknown as Config;

    vi.mocked(randomUUID).mockImplementation(
      () =>
        `00000000-0000-0000-0000-00000000000${++uuidCounter}` as `${string}-${string}-${string}-${string}-${string}`,
    );
    vi.mocked(path.join).mockImplementation((...args) => args.join('/'));
    vi.mocked(path.dirname).mockImplementation((p) =>
      p.split('/').slice(0, -1).join('/'),
    );
    vi.mocked(execFileSync).mockReturnValue('main\n');
    vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    vi.mocked(jsonl.writeLine).mockResolvedValue(undefined);
    const lease = {
      sessionId: 'test-session-id',
      ownerId: 'test-owner-id',
      appendJsonLine: vi.fn((record: unknown) =>
        jsonl.writeLine('/test/session.jsonl', record),
      ),
      assertOwnedAndUnchanged: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
    } as unknown as SessionWriterLease;
    svc = new ChatRecordingService(config);
    svc.activate(lease);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const writes = () =>
    vi.mocked(jsonl.writeLine).mock.calls.map((call) => call[1] as ChatRecord);
  const subtypes = (records: ChatRecord[]) =>
    records.map((record) => record.subtype);
  async function flushed() {
    await svc.flush();
    return writes()[0]!;
  }
  async function flushedAll() {
    await svc.flush();
    return writes();
  }
  const user = (text: string) => svc.recordUserMessage([{ text }]);
  const recordModel = (modelId: string) =>
    svc.recordSessionModel({ modelId, authType: 'openai' });

  it('records the prelude as a system record with its message', async () => {
    const prelude = {
      role: 'user' as const,
      parts: [{ text: '<system-reminder>\nprelude\n</system-reminder>' }],
    };

    svc.recordStartupContext(prelude);
    user('hello');
    const record = await flushed();

    expect(record).toMatchObject({
      type: 'system',
      subtype: 'startup_context',
      message: prelude,
    });
    expect(record.message).not.toBe(prelude);
  });

  it('does not create a transcript for a session with no turns', async () => {
    svc.recordStartupContext({
      role: 'user',
      parts: [{ text: '<system-reminder>\nprelude\n</system-reminder>' }],
    });
    await svc.flush();

    expect(writes()).toHaveLength(0);

    user('hello');

    expect(subtypes(await flushedAll())).toEqual([
      'startup_context',
      undefined,
    ]);
  });

  it('parents the first real record on the flushed prelude', async () => {
    svc.recordStartupContext({
      role: 'user',
      parts: [{ text: '<system-reminder>\nprelude\n</system-reminder>' }],
    });
    user('hello');

    const [preludeRecord, userRecord] = await flushedAll();
    expect(preludeRecord!.parentUuid).toBeNull();
    expect(userRecord!.parentUuid).toBe(preludeRecord!.uuid);
  });

  it('parents the first strict record on the flushed prelude', async () => {
    svc.recordStartupContext({
      role: 'user',
      parts: [{ text: '<system-reminder>\nprelude\n</system-reminder>' }],
    });
    await recordModel('scratch-model');
    user('hello');

    const [preludeRecord, modelRecord, userRecord] = await flushedAll();
    expect(subtypes([preludeRecord!, modelRecord!, userRecord!])).toEqual([
      'startup_context',
      'session_model',
      undefined,
    ]);
    expect(preludeRecord!.parentUuid).toBeNull();
    expect(modelRecord!.parentUuid).toBe(preludeRecord!.uuid);
    expect(userRecord!.parentUuid).toBe(modelRecord!.uuid);
  });

  it('records a mid-session context reminder after the prelude, in order', async () => {
    const reminder = {
      role: 'user' as const,
      parts: [
        { text: '<system-reminder>\nlate MCP tools\n</system-reminder>' },
      ],
    };
    svc.recordStartupContext({
      role: 'user',
      parts: [{ text: '<system-reminder>\nprelude\n</system-reminder>' }],
    });
    svc.recordContextReminder(reminder);
    user('hello');

    const [preludeRecord, reminderRecord, userRecord] = await flushedAll();
    expect(subtypes([preludeRecord!, reminderRecord!, userRecord!])).toEqual([
      'startup_context',
      'context_reminder',
      undefined,
    ]);
    expect(reminderRecord).toMatchObject({
      type: 'system',
      message: reminder,
    });
    expect(reminderRecord!.message).not.toBe(reminder);
    expect(reminderRecord!.parentUuid).toBe(preludeRecord!.uuid);
    expect(userRecord!.parentUuid).toBe(reminderRecord!.uuid);
  });
});
