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
  reads: 0,
}));

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  readSettingsSnapshot: () => {
    settingsMock.reads += 1;
    return {
      merged: {
        ui: {
          enableFollowupSuggestions: settingsMock.enableFollowupSuggestions,
        },
      },
    };
  },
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
    settingsMock.reads = 0;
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

  it('restores a sidecar without daemonPromptId only for its own latest completed turn', async () => {
    const dir = makeDir();
    const transcriptPath = path.join(dir, 'sess-1.jsonl');
    writeTranscript(transcriptPath, [
      {
        type: 'user',
        promptId: 'sess-1########1',
        message: { parts: [{ text: 'Fix bug' }] },
      },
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

  it('rejects and removes a sidecar without daemonPromptId that cannot be bound to the latest turn', async () => {
    const cases: Array<{
      name: string;
      records: Array<Record<string, unknown>>;
    }> = [
      {
        name: 'newer out-of-band turn after the sidecar turn',
        records: [
          {
            type: 'user',
            promptId: 'sess-1########1',
            message: { parts: [{ text: 'Fix bug' }] },
          },
          { type: 'assistant', message: { parts: [{ text: 'Done' }] } },
          {
            type: 'user',
            promptId: 'resumed########1',
            message: { parts: [{ text: 'Interactive follow-up' }] },
          },
          { type: 'assistant', message: { parts: [{ text: 'Also done' }] } },
          {
            type: 'system',
            subtype: 'turn_result',
            systemPayload: {
              promptId: 'resumed-turn',
              state: 'completed',
              stopReason: 'end_turn',
            },
          },
        ],
      },
      {
        name: 'latest user record has no prompt id',
        records: [
          { type: 'user', message: { parts: [{ text: 'Fix bug' }] } },
          { type: 'assistant', message: { parts: [{ text: 'Done' }] } },
        ],
      },
      {
        name: 'own turn has only a sidechain reply',
        records: [
          {
            type: 'user',
            promptId: 'sess-1########1',
            message: { parts: [{ text: 'Fix bug' }] },
          },
          {
            type: 'assistant',
            isSidechain: true,
            message: { parts: [{ text: 'Subagent reply' }] },
          },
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
        promptId: 'sess-1########1',
        suggestion: 'Old suggestion',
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

  it('binds a prompt-id-less sidecar to the latest turn_result outcome', async () => {
    const dir = makeDir();
    const transcriptPath = path.join(dir, 'sess-1.jsonl');
    const sidecar = {
      version: 1 as const,
      sessionId: 'sess-1',
      promptId: 'sess-1########1',
      suggestion: 'Next step',
      suggestions: [],
      updatedAt: 1,
    };
    const turn = (state: string, stopReason: string) => [
      {
        type: 'user',
        promptId: 'sess-1########1',
        message: { parts: [{ text: 'Fix bug' }] },
      },
      { type: 'assistant', message: { parts: [{ text: 'Partial' }] } },
      {
        type: 'system',
        subtype: 'turn_result',
        systemPayload: { promptId: 'dp-1', state, stopReason },
      },
    ];

    for (const [state, stopReason] of [
      ['cancelled', 'cancelled'],
      ['completed', 'max_tokens'],
    ]) {
      writeTranscript(transcriptPath, turn(state!, stopReason!));
      expect({
        stopReason,
        freshness: await isFollowupSidecarFresh(transcriptPath, sidecar),
      }).toEqual({ stopReason, freshness: 'stale' });
    }

    writeTranscript(transcriptPath, [
      {
        type: 'user',
        promptId: 'sess-1########1',
        message: { parts: [{ text: 'Fix bug' }] },
      },
      {
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId: 'dp-1',
          state: 'completed',
          stopReason: 'end_turn',
        },
      },
    ]);
    expect(await isFollowupSidecarFresh(transcriptPath, sidecar)).toBe('fresh');
  });

  it('drops the record cut by the 256 KiB tail window and keeps the sidecar when nothing else decides', async () => {
    const dir = makeDir();
    const transcriptPath = path.join(dir, 'sess-1.jsonl');
    const sidecarPath = sessionFollowupSidecarPathForTranscript(transcriptPath);
    const cutRecord = JSON.stringify({
      type: 'user',
      message: { parts: [{ text: 'Newer prompt' }] },
    });
    // JSON whitespace keeps the cut fragment parseable, so only the
    // first-line drop stops it from being read as a newer foreground prompt.
    fs.writeFileSync(
      transcriptPath,
      `${' '.repeat(300 * 1024)}${cutRecord}\n`,
      'utf8',
    );
    writeSessionFollowupSidecar(sidecarPath, {
      sessionId: 'sess-1',
      promptId: 'sess-1########5',
      daemonPromptId: 'dp-5',
      suggestion: 'Run tests',
      suggestions: [],
      updatedAt: Date.now(),
    });
    const read = () =>
      readRestoredFollowupSuggestion({
        sessionService: { getSessionTranscriptPath: () => transcriptPath },
        sessionId: 'sess-1',
        storageSessionId: 'sess-1',
        workspaceCwd: dir,
        workspaceTrusted: true,
        environment: {},
      });

    expect(await read()).toBeUndefined();
    expect(fs.existsSync(sidecarPath)).toBe(true);

    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId: 'dp-5',
          state: 'completed',
          stopReason: 'end_turn',
        },
      })}\n`,
    );
    expect(await read()).toEqual({
      sessionId: 'sess-1',
      promptId: 'sess-1########5',
      daemonPromptId: 'dp-5',
      suggestion: 'Run tests',
    });
  });

  it('keeps the sidecar when the transcript is unreadable instead of treating it as stale', async () => {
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
    fs.chmodSync(transcriptPath, 0o000);
    try {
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
    } finally {
      fs.chmodSync(transcriptPath, 0o600);
    }
  });

  it('does not read settings when no sidecar exists', async () => {
    const dir = makeDir();
    const transcriptPath = path.join(dir, 'sess-1.jsonl');
    writeTranscript(transcriptPath, [
      { type: 'user', message: { parts: [{ text: 'Fix bug' }] } },
    ]);

    const restored = await readRestoredFollowupSuggestion({
      sessionService: { getSessionTranscriptPath: () => transcriptPath },
      sessionId: 'sess-1',
      storageSessionId: 'sess-1',
      workspaceCwd: dir,
      workspaceTrusted: true,
      environment: {},
    });

    expect(restored).toBeUndefined();
    expect(settingsMock.reads).toBe(0);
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
    ).toBe('stale');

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
