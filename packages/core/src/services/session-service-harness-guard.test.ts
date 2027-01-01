/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getHarnessProjectDir } from './harness-transcript-io.js';
import { SessionService } from './sessionService.js';

describe('SessionService.hasActiveHarnessTranscript', () => {
  const dirs: string[] = [];
  const origQwenHome = process.env['QWEN_HOME'];

  afterEach(() => {
    if (origQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = origQwenHome;
    }
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns true only when an active Harness transcript belonging to this project exists', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-harness-guard-'));
    dirs.push(tmp);
    const runtimeBaseDir = path.join(tmp, 'home');
    const projectRoot = path.join(tmp, 'repo');
    fs.mkdirSync(runtimeBaseDir, { recursive: true });
    fs.mkdirSync(projectRoot, { recursive: true });
    process.env['QWEN_HOME'] = runtimeBaseDir;

    const service = new SessionService(projectRoot);
    const sessionId = '11111111-1111-4111-8111-111111111111';

    expect(await service.hasActiveHarnessTranscript(sessionId)).toBe(false);

    const harnessDir = getHarnessProjectDir(runtimeBaseDir, projectRoot);
    fs.mkdirSync(harnessDir, { recursive: true });
    fs.writeFileSync(
      path.join(harnessDir, `${sessionId}.jsonl`),
      `${JSON.stringify({
        type: 'user',
        uuid: 'u-1',
        parentUuid: null,
        sessionId,
        cwd: projectRoot,
        timestamp: '2026-12-30T00:00:00.000Z',
        message: { role: 'user', content: 'hello' },
      })}\n`,
      'utf8',
    );

    expect(await service.hasActiveHarnessTranscript(sessionId)).toBe(true);
    expect(await service.hasActiveHarnessTranscript('../escape')).toBe(false);

    // A Harness transcript whose cwd belongs to a different project must not match.
    const foreignId = '22222222-2222-4222-8222-222222222222';
    fs.writeFileSync(
      path.join(harnessDir, `${foreignId}.jsonl`),
      `${JSON.stringify({
        type: 'user',
        uuid: 'u-2',
        parentUuid: null,
        sessionId: foreignId,
        cwd: path.join(tmp, 'other-repo'),
        timestamp: '2026-12-30T00:00:00.000Z',
        message: { role: 'user', content: 'hello' },
      })}\n`,
      'utf8',
    );
    expect(await service.hasActiveHarnessTranscript(foreignId)).toBe(false);
  });
});
