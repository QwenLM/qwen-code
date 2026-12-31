/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionTranscriptReader } from './session-transcript-reader.js';
import {
  isRustTranscriptSelectDisabled,
  setNativeTranscriptSelectModeHookForTest,
} from './session-transcript-native-select.js';
import { resolveSessionScanner } from './session-scanner.js';

describe.skipIf(!resolveSessionScanner() || isRustTranscriptSelectDisabled())(
  'native restore goal anchor',
  () => {
    let tmpRoot: string;
    let reader: SessionTranscriptReader;

    beforeEach(async () => {
      tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-goal-anchor-'));
      const workspaceDir = path.join(tmpRoot, 'ws');
      const runtimeDir = path.join(tmpRoot, 'runtime');
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.mkdir(runtimeDir, { recursive: true });
      reader = new SessionTranscriptReader(
        workspaceDir,
        undefined,
        runtimeDir,
        {
          allowPersistedIndexCache: false,
        },
      );
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '');
      vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
    });

    afterEach(async () => {
      setNativeTranscriptSelectModeHookForTest(undefined);
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    async function writeGoalSession(sessionId: string, tornTail = false) {
      const filePath = reader.getSessionFilePath(sessionId);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const ts = '2026-01-01T00:00:00.000Z';
      const records = [
        {
          uuid: 'u1',
          parentUuid: null,
          sessionId,
          timestamp: ts,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
        },
        {
          uuid: 'a1',
          parentUuid: 'u1',
          sessionId,
          timestamp: ts,
          type: 'assistant',
          model: 'qwen',
          message: { role: 'model', parts: [{ text: 'hi' }] },
        },
        {
          uuid: 'goal-create',
          parentUuid: 'a1',
          sessionId,
          timestamp: ts,
          type: 'system',
          subtype: 'goal_state',
          provenance: 'goal_control',
          systemPayload: {
            v: 2,
            cause: 'create',
            snapshot: {
              v: 2,
              activity: 'idle',
              goal: {
                goalId: 'goal-1',
                revision: 1,
                objective: 'native anchor',
                status: 'active',
                evidenceCursor: { recordId: 'goal-create' },
                turnCount: 0,
                activeTimeMs: 0,
                tokensUsed: 0,
                createdAt: 1,
                updatedAt: 1,
              },
            },
          },
        },
      ];
      const body =
        records.map((record) => JSON.stringify(record)).join('\n') +
        '\n' +
        (tornTail ? '{"uuid":"torn"' : '');
      await fs.writeFile(filePath, body, 'utf8');
      return filePath;
    }

    it('publishes the goal anchor without re-reading the whole transcript', async () => {
      const sessionId = '11111111-1111-4111-8111-0000000000a1';
      await writeGoalSession(sessionId);
      const events: string[] = [];
      setNativeTranscriptSelectModeHookForTest((event) => {
        events.push(event.mode);
      });

      const projection = await reader.readRestoreProjection(sessionId, {
        replay: { kind: 'none' },
      });

      expect(events).toContain('rust');
      expect(projection?.runtime.recording.goalStateAnchor).toEqual({
        recordUuid: 'goal-create',
        turnCount: 1,
        cursorTurnCount: 1,
      });
    });

    it('still restores a goal session when the transcript ends in a torn line', async () => {
      const sessionId = '11111111-1111-4111-8111-0000000000a2';
      await writeGoalSession(sessionId, true);
      const events: string[] = [];
      setNativeTranscriptSelectModeHookForTest((event) => {
        events.push(event.mode);
      });

      await expect(
        reader.readRestoreProjection(sessionId, { replay: { kind: 'none' } }),
      ).resolves.toEqual(
        expect.objectContaining({
          runtime: expect.objectContaining({
            recording: expect.objectContaining({
              goalState: expect.objectContaining({ cause: 'create' }),
            }),
          }),
        }),
      );
      expect(events.length).toBeGreaterThan(0);
    });
  },
);
