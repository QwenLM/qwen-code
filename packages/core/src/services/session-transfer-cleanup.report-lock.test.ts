/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionService } from './sessionService.js';

const lockError = vi.hoisted(() =>
  Object.assign(new Error('Lock file is already being held'), {
    code: 'ELOCKED',
  }),
);

vi.mock('./session-report-storage.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./session-report-storage.js')>()),
  lockDraftForCleanup: vi.fn().mockRejectedValue(lockError),
}));

const sessionId = '550e8400-e29b-41d4-a716-446655440098';
let root: string;
let source: SessionService;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-transfer-lock-'));
  const cwd = path.join(root, 'source');
  fs.mkdirSync(cwd);
  source = new SessionService(cwd, {
    runtimeBaseDir: path.join(root, '.qwen'),
  });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

it('keeps the transcript when the report draft lock cannot be acquired', async () => {
  const transcript = source.getSessionTranscriptPath(sessionId);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '{"uuid":"u1"}\n');
  await expect(
    source.removeTransferredSession(sessionId, vi.fn()),
  ).rejects.toBe(lockError);
  expect(fs.readFileSync(transcript, 'utf8')).toBe('{"uuid":"u1"}\n');
});
