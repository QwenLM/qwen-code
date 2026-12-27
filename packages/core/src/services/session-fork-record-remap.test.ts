/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  remapSnapshotPromptId,
  remapSystemPayloadForFork,
} from './session-fork-record-remap.js';
import type { ChatRecord } from './chatRecordingService.js';

const src = 'src-session';
const dst = 'dst-session';
const noArtifacts = new Map<string, string>();

it('remaps code-only rewind targets without changing the source session', () => {
  const rewind = { targetPromptId: `${src}########0`, resultHash: null };
  const fork = remapSnapshotPromptId(
    {
      promptId: `${src}########1`,
      trackedFileBackups: {},
      timestamp: new Date(),
      rewinds: { file: rewind },
    },
    src,
    dst,
  );
  expect(fork.promptId).toBe(`${dst}########1`);
  expect(fork.rewinds?.['file']).toEqual({
    targetPromptId: `${dst}########0`,
    resultHash: null,
  });
  expect(rewind.targetPromptId).toBe(`${src}########0`);
});

function uiTelemetryRecord(uiEvent: Record<string, unknown>): ChatRecord {
  return {
    uuid: 'telemetry-1',
    parentUuid: null,
    sessionId: src,
    type: 'system',
    subtype: 'ui_telemetry',
    timestamp: '2026-12-14T00:00:00.000Z',
    cwd: '/repo',
    version: 'test',
    systemPayload: { uiEvent },
  } as unknown as ChatRecord;
}

describe('remapSystemPayloadForFork ui_telemetry slimming', () => {
  it('drops response_text on the prompt-remap path and leaves the source untouched', () => {
    const event = {
      'event.name': 'qwen-code.api_response',
      response_id: 'resp-1',
      response_text: 'legacy reply',
      prompt_id: `${src}#Explore#0`,
    };
    const record = uiTelemetryRecord(event);

    const payload = remapSystemPayloadForFork(
      record,
      src,
      dst,
      noArtifacts,
    ) as unknown as { uiEvent: Record<string, unknown> };

    expect(payload.uiEvent).not.toHaveProperty('response_text');
    expect(payload.uiEvent).toMatchObject({
      'event.name': 'qwen-code.api_response',
      response_id: 'resp-1',
      prompt_id: `${dst}#Explore#0`,
    });
    expect(event).toHaveProperty('response_text', 'legacy reply');
  });

  it('drops response_text on the pass-through path', () => {
    const event = {
      'event.name': 'qwen-code.api_response',
      response_id: 'resp-2',
      response_text: 'unmatched prompt',
    };
    const payload = remapSystemPayloadForFork(
      uiTelemetryRecord(event),
      src,
      dst,
      noArtifacts,
    ) as unknown as { uiEvent: Record<string, unknown> };

    expect(payload.uiEvent).not.toHaveProperty('response_text');
    expect(payload.uiEvent).toMatchObject({ response_id: 'resp-2' });
    expect(event).toHaveProperty('response_text', 'unmatched prompt');
  });

  it('keeps tool_call function_args through the fork copy', () => {
    const event = {
      'event.name': 'qwen-code.tool_call',
      call_id: 'call-1',
      function_name: 'edit',
      function_args: { file_path: '/repo/a.ts' },
    };
    const payload = remapSystemPayloadForFork(
      uiTelemetryRecord(event),
      src,
      dst,
      noArtifacts,
    ) as unknown as { uiEvent: Record<string, unknown> };

    expect(payload.uiEvent['function_args']).toEqual({
      file_path: '/repo/a.ts',
    });
  });

  it('does not throw on a malformed null uiEvent', () => {
    const record = uiTelemetryRecord(
      null as unknown as Record<string, unknown>,
    );
    expect(() =>
      remapSystemPayloadForFork(record, src, dst, noArtifacts),
    ).not.toThrow();
  });
});
