/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SHELL_SCRIPT, runQwen, shellRan } from './helpers/run-qwen.js';

const blockShell = (matcher: string) => ({
  hooks: {
    PreToolUse: [
      {
        matcher,
        hooks: [{ type: 'command', command: 'echo blocked >&2; exit 2' }],
      },
    ],
  },
});

describe('PreToolUse hooks', () => {
  it('[H-HOOK-PreToolUse] a hook matching Bash blocks the shell', async () => {
    const r = await runQwen({
      args: ['--yolo', '-p', 'go'],
      settings: blockShell('Bash'),
      model: SHELL_SCRIPT,
    });
    expect(r.exitCode).toBe(0);
    expect(shellRan(r)).toBe(false);
  });
});
