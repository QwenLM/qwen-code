/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  getCronFilePath,
  readCronTasks,
  updateCronTasks,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  archiveDaemonSessions,
  SessionArchiveCoordinator,
  unarchiveDaemonSessions,
} from './session-archive.js';

describe('session maintenance without a Git executable', () => {
  it.skipIf(process.platform === 'win32')(
    'archives and unarchives a snapshot-free session',
    async () => {
      const root = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-archive-no-git-')),
      );
      const runtimeDir = path.join(root, 'runtime');
      const workspace = path.join(root, 'workspace');
      const sessionId = '550e8400-e29b-41d4-a716-446655449999';
      const originalPath = process.env['PATH'];
      fs.mkdirSync(workspace);
      execFileSync('git', ['init', '-q'], {
        cwd: workspace,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_SYSTEM: '/dev/null',
        },
      });
      Storage.setRuntimeBaseDir(runtimeDir);
      const service = new SessionService(workspace);
      const transcript = service.getSessionTranscriptPath(sessionId);
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(
        transcript,
        `${JSON.stringify({
          uuid: 'record-1',
          parentUuid: null,
          sessionId,
          timestamp: '2024-01-01T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
          cwd: workspace,
          version: '1.0.0',
        })}\n`,
      );
      await updateCronTasks(workspace, () => [
        {
          id: 'bound',
          cron: '0 9 * * *',
          prompt: 'p',
          recurring: true,
          createdAt: 1_700_000_000_000,
          lastFiredAt: null,
          sessionId,
        },
      ]);
      expect(fs.existsSync(getCronFilePath(workspace))).toBe(true);
      expect(fs.existsSync(transcript)).toBe(true);
      await expect(service.getSessionLocation(sessionId)).resolves.toBe(
        'active',
      );
      process.env['PATH'] = path.join(root, 'missing-git-bin');
      try {
        const archive = await archiveDaemonSessions({
          sessionIds: [sessionId],
          service,
          bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
          coordinator: new SessionArchiveCoordinator(),
        });
        expect(archive.archived).toEqual([sessionId]);
        expect(archive.errors).toEqual([]);
        expect(
          fs.existsSync(
            path.join(
              path.dirname(transcript),
              'archive',
              `${sessionId}.jsonl`,
            ),
          ),
        ).toBe(true);
        expect((await readCronTasks(workspace))[0]?.enabled).toBe(false);

        const unarchive = await unarchiveDaemonSessions({
          sessionIds: [sessionId],
          service,
          coordinator: new SessionArchiveCoordinator(),
        });
        expect(unarchive.unarchived).toEqual([sessionId]);
        expect(unarchive.errors).toEqual([]);
        expect(fs.existsSync(transcript)).toBe(true);
        expect((await readCronTasks(workspace))[0]?.enabled).toBe(true);
      } finally {
        if (originalPath === undefined) {
          delete process.env['PATH'];
        } else {
          process.env['PATH'] = originalPath;
        }
        fs.rmSync(root, { recursive: true, force: true });
        Storage.setRuntimeBaseDir(null);
      }
    },
  );
});
