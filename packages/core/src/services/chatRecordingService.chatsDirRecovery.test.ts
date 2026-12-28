/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { ChatRecordingService } from './chatRecordingService.js';

const SESSION_ID = '660e8400-e29b-41d4-a716-446655440001';

describe('ChatRecordingService - empty chats dir recovery', () => {
  let root: string;
  let projectDir: string;
  const recorders: ChatRecordingService[] = [];

  function makeConfig(): Config {
    return {
      getSessionId: () => SESSION_ID,
      getProjectRoot: () => root,
      getCliVersion: () => '1.0.0',
      getModel: () => 'test-model',
      getAuthType: () => undefined,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getFastModel: () => undefined,
      isInteractive: () => false,
      getDebugMode: () => false,
      getResumedSessionData: () => undefined,
      storage: {
        getRuntimeBaseDir: () => path.join(root, '.qwen'),
        getProjectDir: () => projectDir,
        getProjectTempDir: () => path.join(root, '.qwen', 'tmp'),
      },
    } as unknown as Config;
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-chats-recovery-'));
    projectDir = path.join(root, '.qwen', 'projects', 'test-project');
  });

  afterEach(async () => {
    for (const r of recorders.splice(0)) {
      await r.flush().catch(() => {});
    }
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('recreates chats/ and writes the transcript if empty chats/ was removed after chatsDirEnsured latched', async () => {
    const service = new ChatRecordingService(
      makeConfig(),
      undefined,
      /* writerLeaseRequired */ false,
    );
    recorders.push(service);

    // Prime chatsDirEnsured = true without writing any file inside chats/.
    const chatsDir = (
      service as unknown as { ensureChatsDir(): string }
    ).ensureChatsDir();
    const transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
    expect(fs.existsSync(chatsDir)).toBe(true);

    // Simulate another process reclaiming the empty chats/ and projectDir.
    fs.rmdirSync(chatsDir);
    fs.rmdirSync(projectDir);
    expect(fs.existsSync(chatsDir)).toBe(false);

    service.recordUserMessage('hello after chats dir removal');
    await service.flush();

    expect(fs.existsSync(transcriptPath)).toBe(true);
    const content = fs.readFileSync(transcriptPath, 'utf8');
    expect(content).toContain('hello after chats dir removal');
  });

  it('retries once on ENOENT in createConversationFile if chats/ vanishes after ensureChatsDir', async () => {
    const service = new ChatRecordingService(
      makeConfig(),
      undefined,
      /* writerLeaseRequired */ false,
    );
    recorders.push(service);

    const chatsDir = (
      service as unknown as { ensureChatsDir(): string }
    ).ensureChatsDir();
    const transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);

    // Remove chats/ after ensureChatsDir already ran and invoke
    // createConversationFile directly so the first wx write hits a real
    // kernel ENOENT and exercises the mkdirSync + single-retry recovery.
    fs.rmSync(chatsDir, { recursive: true, force: true });
    expect(fs.existsSync(chatsDir)).toBe(false);

    (
      service as unknown as { createConversationFile(p: string): void }
    ).createConversationFile(transcriptPath);

    expect(fs.existsSync(transcriptPath)).toBe(true);

    service.recordUserMessage('hello after wx race');
    await service.flush();

    expect(fs.readFileSync(transcriptPath, 'utf8')).toContain(
      'hello after wx race',
    );
  });

  it('recreates chats/ directly on a subsequent ensureChatsDir() call after external removal', () => {
    const service = new ChatRecordingService(
      makeConfig(),
      undefined,
      /* writerLeaseRequired */ false,
    );
    recorders.push(service);

    const ensure = () =>
      (service as unknown as { ensureChatsDir(): string }).ensureChatsDir();
    const chatsDir = ensure();
    expect(fs.existsSync(chatsDir)).toBe(true);

    // Remove chats/ without going through createConversationFile so only
    // ensureChatsDir's fs.existsSync(chatsDir) re-check can recreate it.
    fs.rmdirSync(chatsDir);
    fs.rmdirSync(projectDir);
    expect(fs.existsSync(chatsDir)).toBe(false);

    expect(ensure()).toBe(chatsDir);
    expect(fs.existsSync(chatsDir)).toBe(true);
  });
});
