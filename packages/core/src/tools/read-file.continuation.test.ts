/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { runWithToolCallSource } from '../code-mode/tool-call-runtime.js';
import { makeFakeConfig } from '../test-utils/config.js';
import {
  cleanupTmpDir,
  createTmpDir,
} from '../test-utils/file-system-test-helpers.js';
import { ReadFileTool } from './read-file.js';

async function reader(lines: string[], budget = 25_000) {
  const dir = await createTmpDir({ 'page.txt': lines.join('\n') });
  onTestFinished(() => cleanupTmpDir(dir));
  const config = makeFakeConfig({
    targetDir: dir,
    cwd: dir,
    truncateToolOutputThreshold: budget,
    truncateToolOutputLines: 1000,
  });
  onTestFinished(() => config.shutdown());
  const tool = new ReadFileTool(config);
  const file_path = join(dir, 'page.txt');
  return (offset?: number, limit?: number) =>
    tool.buildAndExecute(
      { file_path, offset, limit },
      new AbortController().signal,
    );
}

it.each([200, 1200])('recovers line 156 with a %i-line file', async (count) => {
  // Only the larger window exceeds the 100,000-byte read cap.
  const lines = Array.from({ length: count }, (_, i) =>
    String(i + 1).padStart(160, 'x'),
  );
  const read = await reader(lines);
  const first = await read();
  const header = String(first.llmContent).split('\n')[0];
  expect(header).toContain('Line 156 is truncated');
  expect(first.llmContent).not.toContain(lines[155]);
  const offset = Number(header.match(/offset=(\d+)/)?.[1]);
  expect(offset).toBe(155);
  const next = await read(offset, 2);
  expect(next.llmContent).toContain(lines.slice(155, 157).join('\n'));

  const code = await runWithToolCallSource({ kind: 'code_mode' }, () => read());
  expect(code.llmContent).not.toContain('offset=');
  expect(code.codeModeData).toMatchObject({ fields: { endLine: 156 } });
  if (count === 1200)
    expect(code.codeModeData).not.toHaveProperty('fields.nextOffset');
  else expect(code.codeModeData).toMatchObject({ fields: { nextOffset: 155 } });
});

it('does not suggest rereading a line that cannot fit on a fresh page', async () => {
  const read = await reader(['header', 'x'.repeat(2501)], 2500);
  const first = await read();
  expect(first.llmContent).toContain('... [truncated]');
  expect(first.llmContent).not.toContain('offset=');
  const code = await runWithToolCallSource({ kind: 'code_mode' }, () => read());
  expect(code.codeModeData).toMatchObject({ fields: { nextOffset: 1 } });
});

it('does not mark a short line as clipped when the minimum preview includes all of it', async () => {
  const read = await reader(
    ['one', 'two', 'three', 'fourth line here', 'five'],
    20,
  );
  const page = await read(3, 3);
  expect(page.llmContent).toBe(
    'Showing lines 4-5 of 5 total lines.\n\n---\n\nfourth line here\nfive',
  );
  const code = await runWithToolCallSource({ kind: 'code_mode' }, () =>
    read(3, 3),
  );
  expect(code.codeModeData).toMatchObject({ fields: { nextOffset: 4 } });
  expect(code.llmContent).toContain('five... [truncated]');
});

it('resumes a multibyte line that fits the character budget exactly', async () => {
  const line = '中'.repeat(19) + '末';
  const read = await reader(['skip', 'previous line', line, 'next'], 20);
  const first = await read(1, 2);
  expect(first.llmContent).toContain('offset=2');
  expect(first.llmContent).not.toContain('末');
  const next = await read(2, 1);
  expect(next.llmContent).toContain(line);
  expect(next.llmContent).not.toContain('offset=');
});

it.each([20_000, 30_000])(
  'offers more text when the byte cap falls inside a %i-character line',
  async (length) => {
    const line = '第'.repeat(length - 1) + '末';
    const read = await reader(['中'.repeat(20_000), line]);
    const page = await read();
    expect(page.llmContent).toContain('offset=1');
    expect(page.llmContent).toContain('may exceed the read limit');
    expect(page.llmContent).not.toContain('末');
    const more = await read(1, 1);
    expect(more.llmContent).toContain(line.slice(0, 20_000));
    expect(more.llmContent).not.toContain('offset=');
  },
);
