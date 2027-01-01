/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { reply, userText } from './helpers/fake-model.js';
import { frames, runQwen } from './helpers/run-qwen.js';

describe('prompt input', () => {
  it('[H-ARG-prompt] -p "…" runs one turn', async () => {
    const r = await runQwen({ args: ['-p', 'say hi'], model: [reply('hi')] });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('hi\n');
    expect(userText(r.model.requests[0]!)).toContain('say hi');
  });

  it('[H-ARG-prompt] --prompt "…" runs one turn', async () => {
    const r = await runQwen({
      args: ['--prompt', 'say hi'],
      model: [reply('hi')],
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('hi\n');
  });

  it('[H-IN-positional] a positional prompt runs one turn', async () => {
    const r = await runQwen({ args: ['say hi'], model: [reply('hi')] });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('hi\n');
  });

  it('[H-IN-stdin] piped stdin is joined with the -p prompt', async () => {
    const r = await runQwen({
      args: ['-p', 'summarize this'],
      stdin: 'PIPED-CONTENT',
      model: [reply('ok')],
    });
    expect(r.exitCode).toBe(0);
    const text = userText(r.model.requests[0]!);
    expect(text).toContain('PIPED-CONTENT');
    expect(text).toContain('summarize this');
  });

  it('[H-IN-stdin] piped stdin alone is the prompt', async () => {
    const r = await runQwen({
      args: [],
      stdin: 'PIPED-ONLY',
      model: [reply('ok')],
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('ok\n');
    expect(userText(r.model.requests[0]!)).toContain('PIPED-ONLY');
  });

  it('[H-IN-sj-user] stream-json input handles each user line', async () => {
    const line = (content: unknown) =>
      JSON.stringify({ type: 'user', message: { role: 'user', content } });
    const r = await runQwen({
      args: ['--input-format', 'stream-json', '--output-format', 'stream-json'],
      stdin: `${line('FIRST')}\n${line([{ type: 'text', text: 'SECOND' }])}\n`,
      model: [reply('one'), reply('two')],
    });
    expect(r.exitCode).toBe(0);
    expect(r.model.requests).toHaveLength(2);
    expect(userText(r.model.requests[0]!)).toContain('FIRST');
    expect(userText(r.model.requests[1]!)).toContain('SECOND');
    const results = frames(r.stdout).filter((f) => f['type'] === 'result');
    expect(results.map((f) => f['result'])).toEqual(['one', 'two']);
  });
});

describe('sandbox', () => {
  // The CLI writes the global git ignore file and logs under the config
  // home, so a leak out of the sandbox would show up in these paths.
  const watched = [
    path.join(os.homedir(), '.qwen'),
    path.join(os.homedir(), '.config', 'git', 'ignore'),
  ];
  const fingerprint = () =>
    watched.map((p) => {
      try {
        const stat = fs.statSync(p);
        const entries = stat.isDirectory() ? fs.readdirSync(p).sort() : [];
        return { p, mtime: stat.mtimeMs, size: stat.size, entries };
      } catch {
        return { p, missing: true };
      }
    });

  it('a run leaves the real HOME untouched and makes no outside calls', async () => {
    const before = fingerprint();
    const r = await runQwen({ args: ['-p', 'say hi'], model: [reply('hi')] });
    expect(r.exitCode).toBe(0);
    expect(fingerprint()).toEqual(before);
    expect(r.egress).toBe(0);
    expect(r.model.unexpected).toBe(0);
  });
});
