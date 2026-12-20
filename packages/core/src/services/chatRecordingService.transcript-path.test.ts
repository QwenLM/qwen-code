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
import type { SessionWriterLease } from './session-writer-lease.js';

describe('ChatRecordingService.getActiveTranscriptPath', () => {
  let root: string;
  let projectDir: string;
  let sessionId: string;
  let storage: unknown;
  const recorders: ChatRecordingService[] = [];

  const config = () =>
    ({
      getSessionId: () => sessionId,
      getProjectRoot: () => root,
      getCliVersion: () => '1.0.0',
      getModel: () => 'test-model',
      getAuthType: () => undefined,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getFastModel: () => undefined,
      isInteractive: () => false,
      getDebugMode: () => false,
      getResumedSessionData: () => undefined,
      get storage() {
        return storage;
      },
    }) as unknown as Config;

  const legacyRecorder = () => {
    const recorder = new ChatRecordingService(config(), undefined, false);
    recorders.push(recorder);
    return recorder;
  };
  const chatsTranscript = (id: string) =>
    path.join(projectDir, 'chats', `${id}.jsonl`);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-active-transcript-'));
    projectDir = path.join(root, '.qwen', 'projects', 'test-project');
    sessionId = 'test-session-id';
    storage = {
      getRuntimeBaseDir: () => path.join(root, '.qwen'),
      getProjectDir: () => projectDir,
      getProjectTempDir: () => path.join(root, '.qwen', 'tmp'),
    };
  });

  afterEach(async () => {
    for (const recorder of recorders.splice(0)) {
      await recorder.flush().catch(() => {});
    }
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('prefers the leased transcript path over the config chats directory', () => {
    const service = new ChatRecordingService(config());
    service.activate({
      sessionId,
      ownerId: 'owner',
      transcriptPath: '/leased/test-session-id.jsonl',
      appendJsonLine: vi.fn().mockResolvedValue(undefined),
      assertOwnedAndUnchanged: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
      sealForHandoff: vi.fn().mockResolvedValue(undefined),
    } as unknown as SessionWriterLease);
    expect(service.getActiveTranscriptPath()).toBe(
      '/leased/test-session-id.jsonl',
    );
  });

  it('keeps the cached conversation file after the config session id moves', async () => {
    const recorder = legacyRecorder();
    expect(recorder.getActiveTranscriptPath()).toBe(
      chatsTranscript('test-session-id'),
    );
    recorder.recordUserMessage([{ text: 'hello' }]);
    await recorder.flush();
    sessionId = 'new-session-id';
    expect(recorder.getActiveTranscriptPath()).toBe(
      chatsTranscript('test-session-id'),
    );
  });

  it('falls back to the current session id in the chats directory and returns undefined without storage', () => {
    const recorder = legacyRecorder();
    sessionId = 'other-session-id';
    expect(recorder.getActiveTranscriptPath()).toBe(
      chatsTranscript('other-session-id'),
    );
    storage = undefined;
    expect(recorder.getActiveTranscriptPath()).toBeUndefined();
  });
});
