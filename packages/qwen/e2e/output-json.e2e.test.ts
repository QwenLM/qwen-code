/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { reply } from './helpers/fake-model.js';
import { pending } from './helpers/pending.js';
import { runQwen } from './helpers/run-qwen.js';

describe('text and json output', () => {
  it('[H-OUT-text] text output is only the reply', async () => {
    const r = await runQwen({ args: ['-p', 'say hi'], model: [reply('hi')] });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('hi\n');
    expect(r.stderr).toBe('');
  });

  for (const flag of ['--output-format', '-o']) {
    pending(
      `[H-OUT-json] ${flag} json prints the message array, .[-1].result is the reply`,
      [/json output is an array: expected false/, /"type":"result"/],
      async () => {
        const r = await runQwen({
          args: ['-p', 'say hi', flag, 'json'],
          model: [reply('hi')],
        });
        expect(r.exitCode, 'exit code').toBe(0);
        const messages = JSON.parse(r.stdout) as Array<Record<string, unknown>>;
        expect(Array.isArray(messages), 'json output is an array').toBe(true);
        expect(messages.at(-1)?.['result']).toBe('hi');
      },
    );
  }
});
