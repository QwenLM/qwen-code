/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { reply, userText } from './helpers/fake-model.js';
import { newSandbox, runQwen } from './helpers/run-qwen.js';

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
