/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { reply, userText, type ChatRequest } from './helpers/fake-model.js';
import { pending } from './helpers/pending.js';
import { newSandbox, runQwen } from './helpers/run-qwen.js';
import type { LegacyScenario } from './helpers/sandbox.js';

describe('sessions created by this version', () => {
  it.each([['-c'], ['--continue']])(
    '[H-SES-continue][H-ARG-continue] %s continues the last session',
    async (flag) => {
      const sandbox = await newSandbox();
      const first = await runQwen({
        sandbox,
        args: ['-p', 'FIRST-PROMPT'],
        model: [reply('FIRST-REPLY')],
      });
      expect(first.exitCode).toBe(0);

      const second = await runQwen({
        sandbox,
        args: [flag, '-p', 'SECOND-PROMPT'],
        model: [reply('ok')],
      });
      expect(second.exitCode).toBe(0);
      const request = second.model.requests[0]!;
      expect(userText(request)).toContain('FIRST-PROMPT');
      expect(JSON.stringify(request.messages)).toContain('FIRST-REPLY');
    },
  );

  it.each([['-r'], ['--resume']])(
    '[H-SES-resume][H-ARG-resume] %s <id> resumes that session',
    async (flag) => {
      const sandbox = await newSandbox();
      const first = await runQwen({
        sandbox,
        args: ['-p', 'FIRST-PROMPT', '--output-format', 'json'],
        model: [reply('FIRST-REPLY')],
      });
      expect(first.exitCode).toBe(0);
      const sessionId = /"session_id":"([^"]+)"/.exec(first.stdout)?.[1];
      expect(sessionId).toBeDefined();

      const second = await runQwen({
        sandbox,
        args: [flag, sessionId!, '-p', 'SECOND-PROMPT'],
        model: [reply('ok')],
      });
      expect(second.exitCode).toBe(0);
      expect(userText(second.model.requests[0]!)).toContain('FIRST-PROMPT');
    },
  );
});

describe('sessions written by 0.29.2', () => {
  const RESUME_TODAY = [/Invalid session identifier/];
  const CONTINUE_TODAY = [/No conversation found to continue/];

  const cases: Array<[LegacyScenario, (request: ChatRequest) => void]> = [
    [
      'text',
      (request) => {
        expect(userText(request)).toContain('FIRST-PROMPT');
        expect(JSON.stringify(request.messages)).toContain('FIRST-REPLY');
      },
    ],
    [
      'tool-call',
      (request) => {
        // Only the output: how a 0.x tool name replays is up to the reader.
        expect(JSON.stringify(request.messages)).toContain('TOOL-OUTPUT');
        expect(JSON.stringify(request.messages)).toContain('FIRST-REPLY');
      },
    ],
    [
      'multi-turn',
      (request) => {
        const text = JSON.stringify(request.messages);
        const order = [
          'FIRST-PROMPT',
          'FIRST-REPLY',
          'SECOND-PROMPT',
          'SECOND-REPLY',
        ].map((marker) => text.indexOf(marker));
        expect(order.every((at) => at >= 0)).toBe(true);
        expect(order).toEqual([...order].sort((a, b) => a - b));
      },
    ],
    [
      'compressed',
      (request) => {
        const text = JSON.stringify(request.messages);
        expect(text).toContain('COMPRESSED-SUMMARY');
        expect(text).not.toContain('FIRST-REPLY');
      },
    ],
  ];

  for (const [scenario, check] of cases) {
    pending(
      `[H-SES-cross-version][H-ARG-resume] --resume <id> resumes a 0.29.2 ${scenario} session`,
      RESUME_TODAY,
      async () => {
        const sandbox = await newSandbox();
        const id = await sandbox.seedLegacySession(scenario);
        const r = await runQwen({
          sandbox,
          args: ['--resume', id, '-p', 'NEXT-PROMPT'],
          model: [reply('ok')],
        });
        expect(r.exitCode).toBe(0);
        check(r.model.requests[0]!);
      },
    );

    pending(
      `[H-SES-cross-version][H-ARG-continue] --continue picks up a 0.29.2 ${scenario} session`,
      CONTINUE_TODAY,
      async () => {
        const sandbox = await newSandbox();
        await sandbox.seedLegacySession(scenario);
        const r = await runQwen({
          sandbox,
          args: ['--continue', '-p', 'NEXT-PROMPT'],
          model: [reply('ok')],
        });
        expect(r.exitCode).toBe(0);
        check(r.model.requests[0]!);
      },
    );
  }
});
