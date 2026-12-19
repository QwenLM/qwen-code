/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../check-folder-shape.mjs';

describe('check-folder-shape report errors', () => {
  it('emits structured errors when --report cannot scan a source root', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'folder-shape-report-err-'));
    const exitBefore = process.exitCode;
    const realLog = console.log;
    const realError = console.error;
    const out = [];
    const err = [];
    try {
      console.log = (...args) => out.push(args.join(' '));
      console.error = (...args) => err.push(args.join(' '));

      process.exitCode = 0;
      await main({ argv: ['--report', '--json'], repoRoot: empty, env: {} });
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(out.join('\n')).error).toContain(
        'Configured source root',
      );
      expect(err.join('\n')).toContain('::error::');

      out.length = 0;
      err.length = 0;
      process.exitCode = 0;
      await main({ argv: ['--report'], repoRoot: empty, env: {} });
      expect(process.exitCode).toBe(1);
      expect(out.join('\n')).toContain('::error::');
      expect(out.join('\n')).toContain('Configured source root');
    } finally {
      console.log = realLog;
      console.error = realError;
      process.exitCode = exitBefore;
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
