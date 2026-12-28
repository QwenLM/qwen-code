/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  settleTimeoutMs,
  state,
  store,
  wakeDeps,
} from './hosted-harness-session.test-helper.js';
import {
  FILE_PROFILE,
  loadReplacement,
  spyOnAcquire,
  useRuntimeTakeover,
} from './hosted-harness-session-takeover.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type { runHostedHarnessTextTurn } from './hosted-harness-model.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';

type ModelInput = Parameters<typeof runHostedHarnessTextTurn>[0];

describe('saved replies of a Turn that another Harness takes over', () => {
  useRuntimeTakeover();

  // #22430: the control plane keeps published text up to savedReplySequence.
  it.each([
    { lostDuring: 'reply', kept: ['0a', '0b'], dropped: ['1a'] },
    { lostDuring: 'tool', kept: ['0a', '0b', '1a', '1b'], dropped: [] },
  ])(
    'reports where they end when the Harness is lost during a $lostDuring',
    async ({ lostDuring, kept, dropped }) => {
      spyOnAcquire().mockResolvedValue();
      const broker = HostedWorkspaceBroker.prototype;
      vi.spyOn(broker, 'warm').mockResolvedValue();
      vi.spyOn(broker, 'cancel').mockResolvedValue();
      vi.spyOn(broker, 'release').mockResolvedValue();
      vi.spyOn(broker, 'prepare').mockImplementation(async () => randomUUID());
      const lost = new HostedToolRecoveryRequiredError('Harness lost');
      const written = {
        executionStatus: 'success',
        responseParts: [{ text: 'written' }],
      } as never;
      vi.spyOn(broker, 'execute')
        .mockResolvedValue(written)
        .mockResolvedValueOnce(written)
        .mockRejectedValueOnce(lost);
      const server = await app(true);
      const created = await headers(supertest(server).post('/session'))
        .send({
          sessionId: SESSION_ID,
          sessionScope: 'thread',
          managedSessionStore: store(),
          toolProfile: FILE_PROFILE,
        })
        .expect(200);
      const { managed } = (
        wakeDeps.last as { session: { managed: ManagedSession } }
      ).session;

      state.model.mockImplementationOnce(async (call) => {
        const input = call as unknown as ModelInput;
        for (const round of ['0', '1']) {
          await input.textDeltas!.delta(`${round}a`);
          await input.textDeltas!.flush();
          if (round === '1' && lostDuring === 'reply') throw lost;
          await input.textDeltas!.delta(`${round}b`);
          await input.textDeltas!.flush();
          const id = `call-${round}`;
          const args = { file_path: `${round}.txt`, content: 'x' };
          await input.toolTurn!.execute(
            [
              {
                name: 'write_file',
                callId: id,
                args,
                isClientInitiated: false,
                prompt_id: PROMPT_ID,
              },
            ],
            [
              { text: `${round}a${round}b` },
              { functionCall: { id, name: 'write_file', args } },
            ],
            'test-model',
            input.signal,
          );
        }
        throw new Error('unreachable');
      });
      const prompt = [{ type: 'text', text: 'write two files' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', created.body.clientId)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await headers(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', created.body.clientId);
          expect(status.body.recoveryBlocked).toBe(true);
        },
        { timeout: settleTimeoutMs() },
      );
      const deltas = managed.authority
        .eventsInSequenceRange(1, managed.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      await managed.close();

      const { loaded } = await loadReplacement();

      expect(loaded.status).toBe(200);
      const { phase, savedReplySequence } =
        loaded.body._meta['qwen.daemon.managedRuntimeRecovery'];
      expect(phase).toBe('results_ready');
      const texts = (saved: boolean) =>
        deltas
          .filter((event) => event.sequence <= savedReplySequence === saved)
          .map((event) => event.payload['text']);
      expect(texts(true)).toEqual(kept);
      expect(texts(false)).toEqual(dropped);
    },
  );
});
