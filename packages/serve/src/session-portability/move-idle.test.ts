/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { preparePortableSession } from '@qwen-code/qwen-code-core/services/portable-session.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { history } from '../__tests__/portable-session-fixture.js';
import { hasCompletedReply } from '../persisted-session-archive.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'move-rewind-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it.each([true, false])(
  'checks the retained turn for a completed reply after rewind (complete=%s)',
  async (complete) => {
    const id = randomUUID();
    const service = new SessionService(root, { runtimeBaseDir: root });
    const file = service.getSessionTranscriptPath(id);
    const initial = history(id, root, 'first prompt');
    const later = {
      uuid: 'later',
      parentUuid: 'assistant',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'later prompt' }] },
    };
    const rewind = {
      uuid: 'rewind',
      parentUuid: complete ? 'assistant' : 'later',
      type: 'system',
      subtype: 'rewind',
      systemPayload: { truncatedCount: 1 },
    };
    const answer = {
      uuid: 'answer',
      parentUuid: 'later',
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'discarded answer' }] },
    };
    const records = complete ? [later, rewind] : [later, answer, rewind];
    const transcript =
      initial +
      records
        .map(
          (record) =>
            JSON.stringify({
              ...record,
              sessionId: id,
              cwd: root,
              timestamp: '2026-12-21T01:01:00.000Z',
              version: 'test',
            }) + '\n',
        )
        .join('');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, transcript);
    const exported = preparePortableSession(transcript, id);
    expect(exported.jsonl).toContain('Report created');
    expect(exported.jsonl).not.toContain('discarded answer');
    expect(exported.jsonl.includes('later prompt')).toBe(!complete);
    await expect(hasCompletedReply(file, id, service)).resolves.toBe(complete);
    // Offline archival still requires a completed physical transcript.
    if (complete)
      await expect(hasCompletedReply(file, id)).resolves.toBe(false);
  },
);
