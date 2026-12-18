/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  sessionFollowupSidecarPathForTranscript,
  writeSessionFollowupSidecar,
} from '@qwen-code/qwen-code-core/services/session-followup-sidecar.js';
import type { BridgeRestoredSession } from '../acp-session-bridge.js';
import {
  isFollowupSidecarFresh,
  readRestoredFollowupSuggestion,
  withFollowupSuggestion,
} from './session-followup-restore.js';

const settingsMock = vi.hoisted(() => ({
  enableFollowupSuggestions: true as boolean | undefined,
}));

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  readSettingsSnapshot: () => ({
    merged: {
      ui: {
        enableFollowupSuggestions: settingsMock.enableFollowupSuggestions,
      },
    },
  }),
}));

describe('session-followup-restore', () => {
  const dirs: string[] = [];

  function makeDir(): string {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-followup-restore-'),
    );
    dirs.push(dir);
    return dir;
  }

  function writeTranscript(
    filePath: string,
    records: Array<Record<string, unknown>>,
  ): void {
    fs.writeFileSync(
      filePath,
      `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    );
  }

  beforeEach(() => {
    settingsMock.enableFollowupSuggestions = true;
  });

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restores a fresh persisted multi-chip suggestion ignoring trailing metadata records', async () => {
    const dir = makeDir();
    const transcriptPath = path.join(dir, 'sess-1.jsonl');
    writeTranscript(transcriptPath, [
      { type: 'user', message: { parts: [{ text: 'Fix bug' }] } },
      { type: 'assistant', message: { parts: [{ text: 'Done' }] } },
      {
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId: 'dp-5',
          state: 'completed',
          stopReason: 'end_turn',
        },
      },
      {
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { customTitle: 'Bug fix' },
      },
      {
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: { uiEvent: { kind: 'request' } },
      },
      {
        type: 'user',
        subtype: 'notification',
        message: { parts: [{ text: 'Background task finished' }] },
      },
      {
        type: 'user',
        backgroundTurn: { turnId: 'bg-1' },
        message: { parts: [{ text: 'Background notification turn' }] },
      },
      {
        type: 'user',
        isSidechain: true,
        message: { parts: [{ text: 'Sidechain prompt' }] },
      },
    ]);
    writeSessionFollowupSidecar(
      sessionFollowupSidecarPathForTranscript(transcriptPath),
      {
        sessionId: 'sess-1',
        promptId: 'sess-1########5',
        daemonPromptId: 'dp-5',
        suggestion: '',
        suggestions: ['Run integration tests', 'Open a PR'],
        updatedAt: Date.now(),
      },
    );

    const restored = await readRestoredFollowupSuggestion({
      sessionService: { getSessionTranscriptPath: () => transcriptPath },
      sessionId: 'sess-1',
      storageSessionId: 'sess-1',
      workspaceCwd: dir,
      workspaceTrusted: true,
      environment: {},
    });

    expect(restored).toEqual({
      sessionId: 'sess-1',
      promptId: 'sess-1########5',
      daemonPromptId: 'dp-5',
      suggestion: '',
      suggestions: ['Run integration tests', 'Open a PR'],
    });
  });

  it('rejects and removes stale sidecars on newer turn, non-end_turn, rewind, or interrupted user prompt', async () => {
    const cases: Array<{
      name: string;
      records: Array<Record<string, unknown>>;
    }> = [
      {
        name: 'newer turn_result with different promptId',
        records: [
          {
            type: 'system',
            subtype: 'turn_result',
            systemPayload: {
              promptId: 'dp-5',
              state: 'completed',
              stopReason: 'end_turn',
            },
          },
          {
            type: 'system',
            subtype: 'turn_result',
            systemPayload: {
              promptId: 'dp-6',
              state: 'completed',
              stopReason: 'end_turn',
            },
          },
        ],
      },
      {
        name: 'matching turn_result cancelled',
        records: [
          {
            type: 'system',
            subtype: 'turn_result',
            systemPayload: {
              promptId: 'dp-5',
              state: 'cancelled',
              stopReason: 'cancelled',
            },
          },
        ],
      },
      {
        name: 'matching turn_result completed but not end_turn',
        records: [
          {
            type: 'system',
            subtype: 'turn_result',
            systemPayload: {
              promptId: 'dp-5',
              state: 'completed',
              stopReason: 'max_tokens',
            },
          },
        ],
      },
      {
        name: 'session_clear after turn_result',
        records: [
          {
            type: 'system',
            subtype: 'turn_result',
            systemPayload: {
              promptId: 'dp-5',
              state: 'completed',
              stopReason: 'end_turn',
            },
          },
          { type: 'system', subtype: 'session_clear', systemPayload: {} },
        ],
      },
      {
        name: 'rewind after turn_result',
        records: [
          {
            type: 'system',
            subtype: 'turn_result',
            systemPayload: {
              promptId: 'dp-5',
              state: 'completed',
              stopReason: 'end_turn',
            },
          },
          { type: 'system', subtype: 'rewind', systemPayload: {} },
        ],
      },
      {
        name: 'newer foreground user message without turn_result',
        records: [
          {
            type: 'system',
            subtype: 'turn_result',
            systemPayload: {
              promptId: 'dp-5',
              state: 'completed',
              stopReason: 'end_turn',
            },
          },
          { type: 'user', message: { parts: [{ text: 'Next prompt' }] } },
        ],
      },
    ];

    for (const c of cases) {
      const dir = makeDir();
      const transcriptPath = path.join(dir, 'sess-1.jsonl');
      const sidecarPath =
        sessionFollowupSidecarPathForTranscript(transcriptPath);
      writeTranscript(transcriptPath, c.records);
      writeSessionFollowupSidecar(sidecarPath, {
        sessionId: 'sess-1',
        promptId: 'sess-1########5',
        daemonPromptId: 'dp-5',
        suggestion: 'Follow up',
        suggestions: [],
        updatedAt: Date.now(),
      });

      const restored = await readRestoredFollowupSuggestion({
        sessionService: { getSessionTranscriptPath: () => transcriptPath },
        sessionId: 'sess-1',
        storageSessionId: 'sess-1',
        workspaceCwd: dir,
        workspaceTrusted: true,
        environment: {},
      });

      expect({ case: c.name, restored }).toEqual({
        case: c.name,
        restored: undefined,
      });
      expect({ case: c.name, exists: fs.existsSync(sidecarPath) }).toEqual({
        case: c.name,
        exists: false,
      });
    }
  });

  it('restores a legacy sidecar without daemonPromptId when an assistant record follows', async () => {
    const dir = makeDir();
    const transcriptPath = path.join(dir, 'sess-1.jsonl');
    writeTranscript(transcriptPath, [
      { type: 'user', message: { parts: [{ text: 'Fix bug' }] } },
      { type: 'assistant', message: { parts: [{ text: 'Done' }] } },
    ]);
    writeSessionFollowupSidecar(
      sessionFollowupSidecarPathForTranscript(transcriptPath),
      {
        sessionId: 'sess-1',
        promptId: 'sess-1########1',
        suggestion: 'Next step',
        suggestions: [],
        updatedAt: Date.now(),
      },
    );

    const restored = await readRestoredFollowupSuggestion({
      sessionService: { getSessionTranscriptPath: () => transcriptPath },
      sessionId: 'sess-1',
      storageSessionId: 'sess-1',
      workspaceCwd: dir,
      workspaceTrusted: true,
      environment: {},
    });

    expect(restored).toEqual({
      sessionId: 'sess-1',
      promptId: 'sess-1########1',
      suggestion: 'Next step',
    });
  });

  it('ignores a sidecar owned by another session without deleting it', async () => {
    const dir = makeDir();
    const transcriptPath = path.join(dir, 'sess-1.jsonl');
    const sidecarPath = sessionFollowupSidecarPathForTranscript(transcriptPath);
    writeTranscript(transcriptPath, [
      {
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId: 'dp-5',
          state: 'completed',
          stopReason: 'end_turn',
        },
      },
    ]);
    writeSessionFollowupSidecar(sidecarPath, {
      sessionId: 'other-session',
      promptId: 'other-session########5',
      daemonPromptId: 'dp-5',
      suggestion: 'Run tests',
      suggestions: [],
      updatedAt: Date.now(),
    });

    const restored = await readRestoredFollowupSuggestion({
      sessionService: { getSessionTranscriptPath: () => transcriptPath },
      sessionId: 'sess-1',
      storageSessionId: 'sess-1',
      workspaceCwd: dir,
      workspaceTrusted: true,
      environment: {},
    });

    expect(restored).toBeUndefined();
    expect(fs.existsSync(sidecarPath)).toBe(true);
  });

  it('omits restored suggestion when disabled in settings without deleting the sidecar', async () => {
    settingsMock.enableFollowupSuggestions = false;
    const dir = makeDir();
    const transcriptPath = path.join(dir, 'sess-1.jsonl');
    const sidecarPath = sessionFollowupSidecarPathForTranscript(transcriptPath);
    writeTranscript(transcriptPath, [
      {
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId: 'dp-5',
          state: 'completed',
          stopReason: 'end_turn',
        },
      },
    ]);
    writeSessionFollowupSidecar(sidecarPath, {
      sessionId: 'sess-1',
      promptId: 'sess-1########5',
      daemonPromptId: 'dp-5',
      suggestion: 'Run tests',
      suggestions: [],
      updatedAt: Date.now(),
    });

    const restored = await readRestoredFollowupSuggestion({
      sessionService: { getSessionTranscriptPath: () => transcriptPath },
      sessionId: 'sess-1',
      storageSessionId: 'sess-1',
      workspaceCwd: dir,
      workspaceTrusted: true,
      environment: {},
    });

    expect(restored).toBeUndefined();
    expect(fs.existsSync(sidecarPath)).toBe(true);
  });

  it('fails closed when transcript is missing and attaches cleanly with withFollowupSuggestion', async () => {
    const dir = makeDir();
    expect(
      await isFollowupSidecarFresh(path.join(dir, 'missing.jsonl'), {
        version: 1,
        sessionId: 's',
        promptId: 's########1',
        daemonPromptId: 'dp-1',
        suggestion: 'hi',
        suggestions: [],
        updatedAt: 1,
      }),
    ).toBe(false);

    const base = { sessionId: 's' } as BridgeRestoredSession;
    expect(withFollowupSuggestion(base, undefined)).toBe(base);
    expect(
      withFollowupSuggestion(base, {
        sessionId: 's',
        promptId: 's########1',
        daemonPromptId: 'dp-1',
        suggestion: 'hi',
      }),
    ).toEqual({
      sessionId: 's',
      followupSuggestion: {
        sessionId: 's',
        promptId: 's########1',
        daemonPromptId: 'dp-1',
        suggestion: 'hi',
      },
    });
  });
});
