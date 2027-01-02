/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { reply, userText } from './helpers/fake-model.js';
import { newSandbox, runQwen } from './helpers/run-qwen.js';

describe('XML <tool_call> fallback recovery (#23707)', () => {
  it('recovers XML <tool_call> text from Chat Completions endpoints and executes the tool', async () => {
    const sandbox = await newSandbox();
    await fs.writeFile(
      path.join(sandbox.project, 'sample.txt'),
      'SYNTHETIC_XML_MARKER_42\n',
    );

    const r = await runQwen({
      args: ['--yolo', '-p', 'read sample.txt'],
      sandbox,
      model: [
        reply(
          '<tool_call><function=Read><parameter=file_path>sample.txt</parameter></function></tool_call>',
        ),
        reply('done'),
      ],
    });

    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stdout).toBe('done\n');
    expect(r.model.requests).toHaveLength(2);
    expect(userText(r.model.requests[1]!)).toContain('SYNTHETIC_XML_MARKER_42');
  });

  it('leaves XML <tool_call> inside a fenced Markdown code block untouched without executing tools', async () => {
    const sandbox = await newSandbox();
    await fs.writeFile(
      path.join(sandbox.project, 'sample.txt'),
      'SHOULD_NOT_BE_READ\n',
    );

    const fenced =
      'Example:\n```xml\n<tool_call><function=Read><parameter=file_path>sample.txt</parameter></function></tool_call>\n```';
    const r = await runQwen({
      args: ['--yolo', '-p', 'show an example'],
      sandbox,
      model: [reply(fenced)],
    });

    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.model.requests).toHaveLength(1);
    expect(r.stdout).toContain('<tool_call><function=Read>');
    expect(r.stdout).not.toContain('SHOULD_NOT_BE_READ');
  });
});
