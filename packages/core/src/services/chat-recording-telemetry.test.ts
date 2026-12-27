/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { AuthType } from '../utils/auth-type.js';
import * as jsonl from '../utils/jsonl-utils.js';
import { ChatRecordingService } from './chatRecordingService.js';
import { appendFencedSessionTelemetrySidecarRecord } from './session-telemetry-sidecar.js';
import type { SessionWriterLease } from './session-writer-lease.js';

vi.mock('../utils/jsonl-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/jsonl-utils.js')>()),
  writeLine: vi.fn(() => Promise.resolve()),
}));
vi.mock('./session-telemetry-sidecar.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./session-telemetry-sidecar.js')>()),
  appendFencedSessionTelemetrySidecarRecord: vi.fn(() => Promise.resolve()),
}));

it('writes ui telemetry to the sidecar without advancing the main chain', async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chat-recording-telemetry-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const sessionId = 'test-session-id';
  const transcriptPath = path.join(dir, 'chats', `${sessionId}.jsonl`);
  const svc = new ChatRecordingService({
    getSessionId: () => sessionId,
    getProjectRoot: () => dir,
    getCliVersion: () => '1.0.0',
    storage: { getProjectDir: () => dir, getProjectTempDir: () => dir },
    getModel: () => 'gemini-pro',
    getAuthType: () => AuthType.USE_GEMINI,
    getApprovalMode: () => ApprovalMode.DEFAULT,
    getResumedSessionData: () => undefined,
  } as unknown as Config);
  svc.activate({
    sessionId,
    transcriptPath,
    assertOwnedAndUnchanged: vi.fn().mockResolvedValue(undefined),
    appendJsonLine: (record: unknown) =>
      jsonl.writeLine(transcriptPath, record),
  } as unknown as SessionWriterLease);
  svc.recordUiTelemetryEvent({
    'event.name': 'qwen-code.api_response',
    'event.timestamp': '2026-06-27T00:00:01.000Z',
    response_id: 'resp-1',
    execution_id: 'req-1',
    model: 'gemini-pro',
    duration_ms: 10,
    input_token_count: 1,
    output_token_count: 1,
    cached_content_token_count: 0,
    thoughts_token_count: 0,
    total_token_count: 2,
    prompt_id: 'prompt-1',
    success: true,
  } as unknown as Parameters<
    ChatRecordingService['recordUiTelemetryEvent']
  >[0]);
  await svc.flush();

  expect(jsonl.writeLine).not.toHaveBeenCalled();
  const calls = vi.mocked(appendFencedSessionTelemetrySidecarRecord).mock.calls;
  expect(calls).toHaveLength(1);
  expect(calls[0]![1]).toMatchObject({
    subtype: 'ui_telemetry',
    parentUuid: null,
  });

  svc.recordUserMessage([{ text: 'after telemetry' }]);
  await svc.flush();
  expect(vi.mocked(jsonl.writeLine).mock.calls[0]![1]).toMatchObject({
    type: 'user',
    parentUuid: null,
  });
});
